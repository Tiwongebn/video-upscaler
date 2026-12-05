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

function interpolateFrames(inDir, outDir, interpolation, gpuId, targetFrames, ctx) {
    return new Promise((resolve, reject) => {
        ctx.log(`[RIFE] Vulkan GPU device: ${gpuId}, target frames: ${targetFrames}`);
        const args = [
            '-i', inDir, '-o', outDir,
            '-m', interpolation.modelPath,
            '-n', targetFrames,
            '-g', gpuId,
            '-f', FRAME_PATTERN,
        ];
        if (interpolation.uhd) args.push('-u');
        const proc = spawn(interpolation.rifePath, args.map(String), { windowsHide: true });
        ctx.setActive(proc);

        // RIFE prints little useful progress, so count finished files instead.
        const timer = setInterval(() => {
            let done = 0;
            try { done = countFrames(outDir); } catch { /* dir may be mid-write */ }
            ctx.progress('interpolating', safePercent(done, targetFrames), `Interpolating frame ${done} of ${targetFrames}`);
        }, 500);

        let stderrTail = '';
        proc.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-2000); });
        proc.on('error', (err) => { clearInterval(timer); reject(err); });
        proc.on('close', (code) => {
            clearInterval(timer);
            ctx.log(`[RIFE] exit code: ${code}`);
            if (code === 0) return resolve();
            const lastLine = stderrTail.trim().split('\n').pop() || '';
            reject(new Error(`RIFE exited with code ${code}${lastLine ? `: ${lastLine}` : ''}`));
        });
    });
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
        await interpolateFrames(currentDir, interpDir, opts.interpolation, opts.gpuId, targetFrames, ctx);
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
