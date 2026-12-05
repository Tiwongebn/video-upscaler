// Frame-based processing pipeline: extract frames, optionally AI upscale them
// with Real-ESRGAN, optionally interpolate new frames with RIFE, then encode.
// Kept free of Electron so it can be exercised from plain Node.

const ffmpeg = require('fluent-ffmpeg');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const FRAME_PATTERN = 'frame%08d.jpg';

// ── Frame rate helpers ──

// Parses an ffprobe rate such as "24000/1001" or "30" into { num, den }.
function parseRate(rate) {
    const [num, den = 1] = String(rate || '').split('/').map(Number);
    if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return null;
    return { num, den };
}

function rateToNumber(rate) {
    return rate.num / rate.den;
}

function formatRate(rate) {
    return rate.den === 1 ? String(rate.num) : `${rate.num}/${rate.den}`;
}

// fpsTarget is "x2" / "x3" / "x4" (multiplier) or a plain number of frames per second.
function resolveTargetRate(sourceRate, fpsTarget) {
    const multiplier = /^x(\d+)$/.exec(String(fpsTarget));
    if (multiplier) {
        const factor = Number(multiplier[1]);
        if (factor < 2) return null;
        return { num: sourceRate.num * factor, den: sourceRate.den };
    }
    const fps = Number(fpsTarget);
    if (!Number.isInteger(fps) || fps <= 0) return null;
    return { num: fps, den: 1 };
}

function describeFps(rate) {
    const value = rateToNumber(rate);
    return Number.isInteger(value) ? String(value) : value.toFixed(3).replace(/0+$/, '');
}

function countFrames(dir) {
    return fs.readdirSync(dir).filter(name => name.toLowerCase().endsWith('.jpg')).length;
}

function safePercent(done, total) {
    if (!Number.isFinite(total) || total <= 0) return 0;
    return Math.max(0, Math.min(99, Math.floor((Number(done || 0) / total) * 100)));
}

function probe(inputPath) {
    return new Promise((resolve, reject) => {
        ffmpeg.ffprobe(inputPath, (err, meta) => {
            if (err) return reject(err);
            const videoStream = meta.streams?.find(s => s.codec_type === 'video');
            const rate = parseRate(videoStream?.avg_frame_rate) || parseRate(videoStream?.r_frame_rate) || { num: 24, den: 1 };
            const duration = Number(meta.format?.duration ?? 0);
            const totalFrames = Number(videoStream?.nb_frames) || Math.ceil(duration * rateToNumber(rate)) || 1;
            resolve({ rate, totalFrames });
        });
    });
}

// ── Stage weights for the overall progress bar ──
function buildStageWeights({ upscale, interpolation }) {
    const weights = { probing: 2, extracting: 8, assembling: 15 };
    if (upscale?.type === 'ai') weights.upscaling = 70;
    if (interpolation) weights.interpolating = upscale?.type === 'ai' ? 30 : 60;
    const total = Object.values(weights).reduce((a, b) => a + b, 0);
    const order = ['probing', 'extracting', 'upscaling', 'interpolating', 'assembling'];
    const offsets = {};
    let acc = 0;
    for (const stage of order) {
        if (!(stage in weights)) continue;
        offsets[stage] = { start: (acc / total) * 100, span: (weights[stage] / total) * 100 };
        acc += weights[stage];
    }
    return offsets;
}

// ── Stages ──

function extractFrames(inputPath, framesDir, rate, totalFrames, ctx) {
    return new Promise((resolve, reject) => {
        // Force constant frame rate so variable-frame-rate sources (phones,
        // screen recordings) produce the right number of frames and stay in sync.
        const cmd = ffmpeg(inputPath)
            .outputOptions(['-q:v 1', '-qmin 1', '-an', '-fps_mode cfr', `-r ${formatRate(rate)}`])
            .output(path.join(framesDir, FRAME_PATTERN))
            .on('progress', p => ctx.progress('extracting', safePercent(p.frames, totalFrames), `Extracting frame ${p.frames || 0} of ${totalFrames}`))
            .on('end', resolve)
            .on('error', reject);
        ctx.setActive(cmd);
        cmd.run();
    });
}

function extractAudio(inputPath, audioPath) {
    return new Promise((resolve) => {
        ffmpeg(inputPath)
            .outputOptions(['-vn', '-map 0:a:0?', '-c:a copy'])
            .output(audioPath)
            .on('end', resolve)
            .on('error', resolve)
            .run();
    });
}

function aiUpscaleFrames(inDir, outDir, upscale, gpuId, totalFrames, ctx) {
    return new Promise((resolve, reject) => {
        ctx.log(`[Real-ESRGAN] Vulkan GPU device: ${gpuId}`);
        const args = ['-i', inDir, '-o', outDir, '-n', upscale.modelName, '-m', upscale.modelsPath, '-f', 'jpg', '-g', gpuId].map(String);
        const proc = spawn(upscale.esrganPath, args, { windowsHide: true });
        ctx.setActive(proc);

        let completedFrames = 0;
        let lastPct = 0;
        const handleOutput = (data) => {
            for (const line of data.toString().split('\n')) {
                const match = line.match(/([\d]+[.,][\d]+)%|^([\d]+)%/);
                if (!match) continue;
                const pct = parseFloat((match[1] || match[2]).replace(',', '.'));
                if (!Number.isFinite(pct)) continue;
                // A frame finished when the per-frame percentage resets near zero.
                if (lastPct >= 80 && pct < 10) completedFrames++;
                lastPct = pct;
                const overall = Math.min(99, Math.floor(((completedFrames + pct / 100) / totalFrames) * 100));
                ctx.progress('upscaling', overall, `Upscaling frame ${completedFrames + 1} of ${totalFrames} (${Math.round(pct)}%)`);
            }
        };
        proc.stderr.on('data', handleOutput);
        proc.stdout.on('data', handleOutput);
        proc.on('error', reject);
        proc.on('close', (code) => {
            ctx.log(`[Real-ESRGAN] exit code: ${code}`);
            code === 0 ? resolve() : reject(new Error(`Real-ESRGAN exited with code ${code}`));
        });
    });
}

// ── RIFE ──
//
// rife-ncnn-vulkan writes everything useful to stderr: the Vulkan device list
// ("[0 NVIDIA GeForce ...]  queueC=..."), errors, and with -v one
// "<in0> <in1> <t> -> <out> done" line per frame. Decode/encode failures are
// printed but do NOT stop the process, so we watch for them ourselves.

const RIFE_TEST_TIMEOUT_MS = 3 * 60 * 1000;   // first run may compile GPU shaders
const RIFE_STALL_TIMEOUT_MS = 5 * 60 * 1000;  // no new frame for this long = stuck
// Lines after which RIFE keeps running but will never produce usable output.
const RIFE_FATAL_LINE = /invalid gpu device|unknown model|only rife-v4|invalid outputpath|(decode|encode) image .* failed|vkAllocateMemory failed|out of (device |host )?memory|vkCreateInstance failed/i;
const RIFE_ERROR_LINE = /fail|error|invalid|unknown|not support/i;

function rifeDeviceName(stderr, gpuId) {
    const match = new RegExp(`^\\[${gpuId} ([^\\]]+)\\]`, 'm').exec(stderr);
    return match ? match[1].trim() : null;
}

// Picks the best Vulkan device from RIFE's device list: NVIDIA, then other
// discrete GPUs, then device 0.
function pickRifeDevice(stderr) {
    const devices = [...stderr.matchAll(/^\[(\d+) ([^\]]+)\]\s+queueC=/gm)].map(m => ({ id: m[1], name: m[2] }));
    const nvidia = devices.find(d => /nvidia/i.test(d.name));
    const discrete = devices.find(d => /radeon rx|geforce|quadro|rtx|arc a/i.test(d.name));
    return (nvidia || discrete || devices[0])?.id ?? null;
}

function rifeDeviceCount(stderr) {
    return (stderr.match(/^\[\d+ [^\]]+\]\s+queueC=/gm) || []).length;
}

function describeRifeFailure(reason, stderr, gpuId) {
    const lines = stderr.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const fatal = lines.filter(l => RIFE_ERROR_LINE.test(l) && !/queueC=| done$/.test(l));
    const devices = rifeDeviceCount(stderr);
    let hint = '';
    if (/invalid gpu device/i.test(stderr)) {
        hint = devices
            ? ` This PC has ${devices} Vulkan device${devices > 1 ? 's' : ''} (0${devices > 1 ? `–${devices - 1}` : ''}); pick one of those under GPU Device.`
            : ' Pick a different device under GPU Device.';
    }
    if (/no progress/.test(reason)) {
        hint = ' Try another GPU Device, update your graphics driver, or check that the GPU has enough free memory.';
    }
    const deviceName = rifeDeviceName(stderr, gpuId);
    const otherLines = lines.filter(l => !/^\[\d+ [^\]]+\]/.test(l) && !/ done$/.test(l));
    const detail = fatal.length ? fatal.slice(-2).join(' | ')
        : otherLines.length ? otherLines.slice(-2).join(' | ')
        : deviceName ? `using ${deviceName}, no error was printed` : 'RIFE printed nothing';
    const err = new Error(`RIFE ${reason} on GPU device ${gpuId}: ${detail}.${hint}`);
    err.rifeLog = stderr;
    return err;
}

// Spawns RIFE and resolves with its stderr. Rejects with a readable error if it
// exits non-zero, prints a fatal line, or makes no progress for stallMs.
function runRife(rifePath, args, { ctx, gpuId, onLine, stallMs, isProgress }) {
    return new Promise((resolve, reject) => {
        ctx.log(`[RIFE] ${rifePath} ${args.join(' ')}`);
        const proc = spawn(rifePath, args.map(String), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        ctx.setActive(proc);

        let stderr = '';
        let partial = '';
        let settled = false;
        let lastActivity = Date.now();

        const finish = (err) => {
            if (settled) return;
            settled = true;
            clearInterval(watchdog);
            if (err) {
                try { proc.kill('SIGTERM'); } catch { /* already gone */ }
                reject(err);
            } else {
                resolve(stderr);
            }
        };

        const watchdog = setInterval(() => {
            if (isProgress?.()) lastActivity = Date.now();
            if (Date.now() - lastActivity > stallMs) {
                const mins = Math.max(1, Math.round(stallMs / 60000));
                finish(describeRifeFailure(`made no progress for ${mins} minute${mins > 1 ? 's' : ''}`, stderr, gpuId));
            }
        }, 1000);

        const handle = (data) => {
            const text = partial + data.toString();
            const lines = text.split(/\r?\n/);
            partial = lines.pop();
            for (const raw of lines) {
                const line = raw.trim();
                if (!line) continue;
                // Keep the head (device list) and a rolling tail of the log.
                stderr = stderr.length < 4000 ? stderr + line + '\n' : stderr.slice(0, 2000) + stderr.slice(-2000) + line + '\n';
                if (/ done$/.test(line)) {
                    lastActivity = Date.now();
                    onLine?.(line, stderr);
                    continue;
                }
                ctx.log(`[RIFE] ${line}`);
                if (RIFE_FATAL_LINE.test(line)) {
                    return finish(describeRifeFailure('failed', stderr, gpuId));
                }
                onLine?.(line, stderr);
            }
        };
        proc.stderr.on('data', handle);
        proc.stdout.on('data', handle);
        proc.on('error', (err) => finish(new Error(`Could not start RIFE (${rifePath}): ${err.message}`)));
        proc.on('close', (code) => {
            if (partial) handle('\n');
            ctx.log(`[RIFE] exit code: ${code}`);
            if (code === 0) finish();
            else finish(describeRifeFailure(`exited with code ${code}`, stderr, gpuId));
        });
    });
}

// Interpolates one frame between the first two inputs. This catches a wrong GPU,
// missing model or a driver problem in seconds instead of after a long silent wait,
// and tells us which device RIFE is really using.
async function rifeSmokeTest(inDir, testDir, interpolation, gpuId, ctx) {
    const inputs = fs.readdirSync(inDir).filter(n => n.toLowerCase().endsWith('.jpg')).sort().slice(0, 2);
    fs.mkdirSync(testDir, { recursive: true });
    const outPath = path.join(testDir, 'test.jpg');
    const args = ['-0', path.join(inDir, inputs[0]), '-1', path.join(inDir, inputs[1]), '-o', outPath,
        '-m', interpolation.modelPath, '-g', gpuId, '-v'];
    if (interpolation.uhd) args.push('-u');

    ctx.progress('interpolating', 0, `Starting RIFE on GPU device ${gpuId} (first run can take a minute)...`);
    const started = Date.now();
    const stderr = await runRife(interpolation.rifePath, args, {
        ctx, gpuId,
        stallMs: interpolation.testTimeoutMs ?? RIFE_TEST_TIMEOUT_MS,
        onLine: (line, log) => {
            const name = rifeDeviceName(log, gpuId);
            if (name) ctx.progress('interpolating', 0, `Starting RIFE on ${name}...`);
        },
    });
    if (!fs.existsSync(outPath)) {
        throw describeRifeFailure('finished the test frame but wrote no image', stderr, gpuId);
    }
    const device = rifeDeviceName(stderr, gpuId);
    ctx.log(`[RIFE] test frame OK on ${device || `device ${gpuId}`} in ${Date.now() - started} ms`);
    return device;
}

async function interpolateFrames(inDir, outDir, interpolation, gpuId, targetFrames, ctx, testDir) {
    ctx.log(`[RIFE] Vulkan GPU device: ${gpuId}, target frames: ${targetFrames}`);
    let device;
    try {
        device = await rifeSmokeTest(inDir, testDir, interpolation, gpuId, ctx);
    } catch (err) {
        // "Auto" guesses the device number from nvidia-smi; if that guess doesn't
        // exist on this PC, use RIFE's own device list instead.
        const picked = interpolation.gpuAuto && /invalid gpu device/i.test(err.message)
            ? pickRifeDevice(err.rifeLog || '') : null;
        if (picked === null || picked === String(gpuId)) throw err;
        ctx.log(`[RIFE] device ${gpuId} does not exist, retrying on device ${picked}`);
        gpuId = picked;
        device = await rifeSmokeTest(inDir, testDir, interpolation, gpuId, ctx);
    }
    const deviceLabel = device ? ` on ${device}` : '';

    let doneLines = 0;
    let filesDone = 0;
    let lastFilesDone = 0;
    const started = Date.now();
    const report = () => {
        try { filesDone = countFrames(outDir); } catch { /* dir may be mid-write */ }
        const done = Math.max(doneLines, filesDone);
        const elapsed = (Date.now() - started) / 1000;
        const rate = done > 0 ? done / elapsed : 0;
        const eta = rate > 0 ? ` · ${Math.ceil((targetFrames - done) / rate / 60)} min left` : '';
        ctx.progress('interpolating', safePercent(done, targetFrames),
            `Interpolating frame ${done} of ${targetFrames}${deviceLabel}${rate ? ` · ${rate.toFixed(1)} fps` : ''}${eta}`);
    };
    const timer = setInterval(report, 1000);

    const args = [
        '-i', inDir, '-o', outDir,
        '-m', interpolation.modelPath,
        '-n', targetFrames,
        '-g', gpuId,
        '-f', FRAME_PATTERN,
        '-v',
    ];
    if (interpolation.uhd) args.push('-u');
    try {
        await runRife(interpolation.rifePath, args, {
            ctx, gpuId,
            stallMs: interpolation.stallTimeoutMs ?? RIFE_STALL_TIMEOUT_MS,
            onLine: (line) => { if (/ done$/.test(line)) doneLines++; },
            isProgress: () => {
                // Saved files also count as progress (in case -v output is buffered).
                let n = 0;
                try { n = countFrames(outDir); } catch { /* ignore */ }
                const moved = n > lastFilesDone;
                lastFilesDone = n;
                return moved;
            },
        });
    } finally {
        clearInterval(timer);
    }
    report();
}

function assembleVideo(framesDir, audioPath, outputPath, rate, frameCount, opts, ctx) {
    return new Promise((resolve, reject) => {
        const useH265 = opts.codecPreference === 'h265';
        const audioExists = fs.existsSync(audioPath) && fs.statSync(audioPath).size > 0;
        const quality = Number.isFinite(Number(opts.crf)) ? Number(opts.crf) : (useH265 ? 20 : 17);

        let cmd = ffmpeg()
            .input(path.join(framesDir, FRAME_PATTERN))
            .inputOptions([`-framerate ${formatRate(rate)}`]);
        if (audioExists) cmd = cmd.input(audioPath);

        const outputOptions = [];
        if (opts.upscale?.type === 'standard' && opts.upscale.filterChain) {
            outputOptions.push('-vf', opts.upscale.filterChain);
        }
        outputOptions.push(
            `-crf ${quality}`,
            '-preset slow',
            '-pix_fmt yuv420p',
            '-movflags +faststart',
        );
        if (!audioExists) outputOptions.push('-an');
        else if (opts.audioMode === 'reencode') outputOptions.push('-c:a aac', '-b:a 192k');
        else outputOptions.push('-c:a copy');

        cmd = cmd
            .videoCodec(useH265 ? 'libx265' : 'libx264')
            .outputOptions(outputOptions)
            .output(outputPath)
            .on('progress', p => ctx.progress('assembling', safePercent(p.frames, frameCount), `Encoding frame ${p.frames || 0} of ${frameCount}`))
            .on('end', resolve)
            .on('error', reject);
        ctx.setActive(cmd);
        cmd.run();
    });
}

// ── Pipeline ──
//
// opts: {
//   inputPath, outputPath, tmpBase, gpuId, codecPreference, crf, audioMode,
//   upscale: null
//          | { type: 'ai', modelName, esrganPath, modelsPath }
//          | { type: 'standard', filterChain },
//   interpolation: null | { fpsTarget, rifePath, modelPath, uhd },
// }
// hooks: { onProgress({ stage, percent, overall, detail }), setActive(cmd), isCanceled(), log(msg) }
async function runFramePipeline(opts, hooks = {}) {
    const offsets = buildStageWeights(opts);
    const ctx = {
        log: hooks.log || (() => {}),
        setActive(cmd) {
            // Called inside each stage's Promise executor, so throwing rejects the stage.
            if (cmd && hooks.isCanceled?.()) throw new Error('Processing canceled.');
            hooks.setActive?.(cmd);
        },
        progress(stage, percent, detail = '') {
            const o = offsets[stage];
            const overall = stage === 'done' ? 100 : (o ? Math.floor(o.start + (percent / 100) * o.span) : 0);
            hooks.onProgress?.({ stage, percent, overall, detail });
        },
    };

    const framesDir = path.join(opts.tmpBase, 'frames');
    const upscaledDir = path.join(opts.tmpBase, 'upscaled');
    const interpDir = path.join(opts.tmpBase, 'interpolated');
    const audioPath = path.join(opts.tmpBase, 'audio.mka');
    fs.mkdirSync(framesDir, { recursive: true });

    ctx.progress('probing', 0, 'Reading file info...');
    const { rate: sourceRate, totalFrames } = await probe(opts.inputPath);

    let outputRate = sourceRate;
    if (opts.interpolation) {
        outputRate = resolveTargetRate(sourceRate, opts.interpolation.fpsTarget);
        if (!outputRate) throw new Error('Invalid target frame rate.');
        if (rateToNumber(outputRate) <= rateToNumber(sourceRate) + 0.01) {
            throw new Error(`Target frame rate must be higher than the source (${describeFps(sourceRate)} fps).`);
        }
    }

    ctx.progress('extracting', 0, 'Extracting frames...');
    await extractFrames(opts.inputPath, framesDir, sourceRate, totalFrames, ctx);
    ctx.setActive(null);
    await extractAudio(opts.inputPath, audioPath);

    let currentDir = framesDir;
    let frameCount = countFrames(framesDir);
    if (frameCount === 0) throw new Error('No frames could be extracted from the video.');

    if (opts.upscale?.type === 'ai') {
        fs.mkdirSync(upscaledDir, { recursive: true });
        ctx.progress('upscaling', 0, 'Starting AI upscale...');
        await aiUpscaleFrames(currentDir, upscaledDir, opts.upscale, opts.gpuId, frameCount, ctx);
        currentDir = upscaledDir;
    }

    if (opts.interpolation) {
        if (frameCount < 2) throw new Error('The video needs at least two frames to interpolate.');
        fs.mkdirSync(interpDir, { recursive: true });
        const targetFrames = Math.round(frameCount * rateToNumber(outputRate) / rateToNumber(sourceRate));
        ctx.progress('interpolating', 0, `Interpolating ${describeFps(sourceRate)} → ${describeFps(outputRate)} fps...`);
        await interpolateFrames(currentDir, interpDir, opts.interpolation, opts.gpuId, targetFrames, ctx, path.join(opts.tmpBase, 'rife-test'));
        currentDir = interpDir;
        frameCount = countFrames(interpDir);
        if (frameCount === 0) throw new Error('RIFE did not produce any frames.');
    }

    ctx.progress('assembling', 0, 'Reassembling video...');
    await assembleVideo(currentDir, audioPath, opts.outputPath, outputRate, frameCount, opts, ctx);
    ctx.setActive(null);
    ctx.progress('done', 100, 'Complete');

    return { outputPath: opts.outputPath, sourceFps: rateToNumber(sourceRate), outputFps: rateToNumber(outputRate) };
}

module.exports = {
    runFramePipeline,
    parseRate,
    resolveTargetRate,
    rateToNumber,
    describeFps,
};
