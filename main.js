const { app, BrowserWindow, ipcMain, dialog, shell, Notification } = require('electron');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegStatic = require('ffmpeg-static');
const ffprobeInstaller = require('@ffprobe-installer/ffprobe');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { exec } = require('child_process');
const { runFramePipeline, parseRate, rateToNumber } = require('./frame-pipeline');

const ffmpegPath = app.isPackaged
    ? path.join(process.resourcesPath, 'bin', 'win', 'ffmpeg.exe')
    : ffmpegStatic;

const ffprobePath = app.isPackaged
    ? path.join(process.resourcesPath, 'bin', 'win', 'ffprobe.exe')
    : ffprobeInstaller.path;

ffmpeg.setFfmpegPath(ffmpegPath);
ffmpeg.setFfprobePath(ffprobePath);

let mainWindow;
let activeCommand = null;
let activeReject = null;
let activeCleanup = null;
let cancelRequested = false;

const FORMAT_EXTENSIONS = {
    mp4: '.mp4',
    mkv: '.mkv',
};

const AI_MODELS = new Set([
    'realesrgan-x4plus',
    'realesrgan-x4plus-anime',
    'realesr-animevideov3-x2',
    'realesr-animevideov3-x3',
    'realesr-animevideov3-x4',
]);

const AI_MODEL_SCALE = {
    'realesrgan-x4plus': 4,
    'realesrgan-x4plus-anime': 4,
    'realesr-animevideov3-x2': 2,
    'realesr-animevideov3-x3': 3,
    'realesr-animevideov3-x4': 4,
};

// Only RIFE v4 models support arbitrary frame counts (needed for e.g. 24 → 60 fps).
const RIFE_MODEL = 'rife-v4.6';
const FPS_TARGETS = new Set(['x2', 'x3', 'x4', '30', '60', '120']);

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 900,
        height: 660,
        minWidth: 720,
        minHeight: 540,
        frame: false,          // we draw our own titlebar
        backgroundColor: '#0f0f0f',
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
        }
    });
    mainWindow.loadFile('index.html');
}

function getOutputExtension(inputPath, outputFormat = 'source') {
    if (outputFormat === 'source') return path.extname(inputPath) || '.mp4';
    return FORMAT_EXTENSIONS[outputFormat] ?? path.extname(inputPath) ?? '.mp4';
}

function outputSuffix(upscaleMode = 'standard', fpsTarget = 'off') {
    const parts = [];
    if (upscaleMode !== 'none') parts.push('upscaled');
    if (fpsTarget && fpsTarget !== 'off') {
        parts.push(/^x\d+$/.test(fpsTarget) ? `${fpsTarget.slice(1)}x_fps` : `${fpsTarget}fps`);
    }
    return parts.length ? `_${parts.join('_')}` : '_upscaled';
}

function defaultOutputPath(inputPath, outputFormat = 'source', suffix = '_upscaled') {
    const parsed = path.parse(inputPath);
    return path.join(parsed.dir, `${parsed.name}${suffix}${getOutputExtension(inputPath, outputFormat)}`);
}

function incrementPath(filePath) {
    if (!fs.existsSync(filePath)) return filePath;
    const parsed = path.parse(filePath);
    let index = 1;
    let candidate;
    do {
        candidate = path.join(parsed.dir, `${parsed.name}_${index}${parsed.ext}`);
        index += 1;
    } while (fs.existsSync(candidate));
    return candidate;
}

function parseResolution(resolution) {
    const [width, height] = String(resolution).split(':').map(Number);
    return { width, height };
}

function isTargetHigher(sourceWidth, sourceHeight, resolution) {
    const target = parseResolution(resolution);
    return Number.isFinite(target.width) && Number.isFinite(target.height)
        && target.width > Number(sourceWidth)
        && target.height > Number(sourceHeight);
}

function sendCompletionNotification(outputPath) {
    if (!Notification.isSupported()) return;
    new Notification({
        title: 'Video upscale complete',
        body: `Saved to ${path.basename(outputPath)}`,
    }).show();
}

function getRealEsrganPaths() {
    const basePath = app.isPackaged
        ? path.join(process.resourcesPath, 'bin', 'win')
        : path.join(__dirname, 'bin', 'win');

    return {
        executable: path.join(basePath, 'realesrgan-ncnn-vulkan.exe'),
        models: path.join(basePath, 'models'),
    };
}

function getRifePaths() {
    const basePath = app.isPackaged
        ? path.join(process.resourcesPath, 'bin', 'win')
        : path.join(__dirname, 'bin', 'win');

    return {
        executable: path.join(basePath, 'rife-ncnn-vulkan.exe'),
        model: path.join(basePath, 'rife-models', RIFE_MODEL),
    };
}

function detectNvidiaGpu() {
    return new Promise((resolve) => {
        exec('nvidia-smi -L', { windowsHide: true }, (error, stdout) => {
            resolve(!error && /GPU\s+\d+:/i.test(stdout || ''));
        });
    });
}

function preferredVulkanGpuId(hasNvidiaGpu) {
    // On many hybrid laptops the integrated GPU is Vulkan device 0 and
    // the NVIDIA dGPU is device 1. Keep single/non-NVIDIA systems on 0.
    return hasNvidiaGpu ? '1' : '0';
}


function detectVulkanGPU() {
    return new Promise((resolve) => {
        // Either ncnn tool can report Vulkan support; use whichever is installed.
        const executable = [getRealEsrganPaths().executable, getRifePaths().executable].find(p => fs.existsSync(p));
        if (!executable) {
            return resolve({ supported: false, device: 'cpu', available: false });
        }

         exec(`"${executable}" -h`, async (error, stdout, stderr) => {
            const output = `${stdout || ''}${stderr || ''}`;
              const hasNvidiaGpu = await detectNvidiaGpu();
            if (output.includes('gpu-id')) {
                 resolve({
                    supported: true,
                    device: 'vulkan',
                    available: true,
                    hasNvidiaGpu,
                    preferredGpuId: preferredVulkanGpuId(hasNvidiaGpu),
                });
            } else {
                resolve({ supported: false, device: 'cpu', available: true, hasNvidiaGpu });
            }
        });
    });
}

// ── Hardware detection ──
// Returns { type, hevcNvencAvailable, hevcQsvAvailable }
function detectHardwareAcceleration() {
    return new Promise((resolve) => {
        exec(`"${ffmpegPath}" -encoders`, (error, stdout) => {
            if (error) return resolve({ type: 'cpu', hevcQsvAvailable: false });

            if (stdout.includes('hevc_nvenc') || stdout.includes('h264_nvenc')) {
                return resolve({
                    type: 'nvidia',
                    hevcNvencAvailable: stdout.includes('hevc_nvenc'),
                    hevcQsvAvailable: false,
                });
            }
            if (stdout.includes('h264_qsv')) {
                return resolve({
                    type: 'intel',
                    hevcQsvAvailable: stdout.includes('hevc_qsv'),
                });
            }
            resolve({ type: 'cpu', hevcQsvAvailable: false });
        });
    });
}

// ── Filter chain builder ──
function buildFilterChain(resolution, denoiseStrength, sharpenStrength, hardwareType) {
    const [width, height] = resolution.split(':');
    const filters = [];

    if (hardwareType === 'nvidia') {
        filters.push(`scale_cuda=${width}:${height}:interp_algo=bicubic`);
        filters.push('hwdownload');
        filters.push('format=nv12');
        if (denoiseStrength > 0) {
            const l = denoiseStrength, c = l * 0.5, lt = l * 1.5, ct = c * 1.5;
            filters.push(`hqdn3d=${l}:${c}:${lt}:${ct}`);
        }
        if (sharpenStrength > 0) {
            filters.push(`unsharp=5:5:${sharpenStrength}:5:5:0`);
        }
    }
    else if (hardwareType === 'intel') {
        let qsvFilter = `vpp_qsv=w=${width}:h=${height}`;
        if (denoiseStrength > 0) {
            qsvFilter += `:denoise=${Math.min(Math.round(denoiseStrength * 10), 100)}`;
        }
        filters.push(qsvFilter);
        filters.push('hwdownload');
        filters.push('format=nv12');
        if (sharpenStrength > 0) {
            filters.push(`unsharp=5:5:${sharpenStrength}:5:5:0`);
        }
    }
    else {
        if (denoiseStrength > 0) {
            const l = denoiseStrength, c = l * 0.5, lt = l * 1.5, ct = c * 1.5;
            filters.push(`hqdn3d=${l}:${c}:${lt}:${ct}`);
        }
        filters.push(`scale=${width}:${height}:flags=lanczos+accurate_rnd`);
        if (sharpenStrength > 0) {
            filters.push(`unsharp=5:5:${sharpenStrength}:5:5:0`);
        }
    }

    return filters.join(',');
}

// ── IPC handlers ──

ipcMain.handle('select-file', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [{ name: 'Videos', extensions: ['mp4', 'mov', 'avi', 'mkv', 'webm'] }]
    });
    return canceled ? null : filePaths[0];
});

ipcMain.handle('select-output', async (event, { inputPath, outputFormat, upscaleMode, fpsTarget }) => {
    const ext = getOutputExtension(inputPath, outputFormat).replace('.', '');
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
        defaultPath: incrementPath(defaultOutputPath(inputPath, outputFormat, outputSuffix(upscaleMode, fpsTarget))),
        filters: [{ name: `${ext.toUpperCase()} video`, extensions: [ext] }]
    });
    return canceled ? null : filePath;
});


ipcMain.handle('detect-hardware', async () => {
    const hw = await detectHardwareAcceleration();
    return hw.type;
});

ipcMain.handle('detect-vulkan', async () => {
    return await detectVulkanGPU();
});


// Probe a file for duration and stream info using ffprobe.
// Returns { duration, width, height } — all optional if probe fails.
ipcMain.handle('probe-file', async (event, filePath) => {
    return new Promise((resolve) => {
        ffmpeg.ffprobe(filePath, (err, metadata) => {
            if (err) return resolve({});
            const duration    = metadata.format?.duration ?? null;
            const videoStream = metadata.streams?.find(s => s.codec_type === 'video');
            const rate = parseRate(videoStream?.avg_frame_rate) || parseRate(videoStream?.r_frame_rate);
            resolve({
                duration,
                width:  videoStream?.width  ?? null,
                height: videoStream?.height ?? null,
                fps:    rate ? rateToNumber(rate) : null,
            });
        });
    });
});

ipcMain.handle('cancel-upscale', async () => {
    if (!activeCommand && !activeReject) return { canceled: false };
    cancelRequested = true;
    if (activeCommand) activeCommand.kill('SIGTERM');
    if (activeReject) activeReject('Processing canceled.');
    if (activeCleanup) activeCleanup();
    activeCommand = null;
    activeReject = null;
    activeCleanup = null;
    return { canceled: true };
});

ipcMain.handle('open-output-folder', async (event, outputPath) => {
    if (!outputPath) return;
    await shell.showItemInFolder(outputPath);
});

ipcMain.handle('frame-pipeline', async (event, {
    inputPath, upscaleMode, modelName, resolution, denoiseStrength, sharpenStrength,
    fpsTarget, codecPreference, crf, audioMode, outputPath, outputFormat, vulkanGpuId,
    sourceWidth, sourceHeight,
}) => {
    if (activeCommand || activeCleanup) throw 'Another job is already running.';

    const interpolate = Boolean(fpsTarget) && fpsTarget !== 'off';
    if (!['ai', 'standard', 'none'].includes(upscaleMode)) throw 'Unsupported upscale method.';
    if (upscaleMode === 'none' && !interpolate) throw 'Choose an upscale method or a frame rate.';

    const normalizedGpuId = String(vulkanGpuId ?? 'auto');
    const gpuId = normalizedGpuId === 'auto'
        ? preferredVulkanGpuId(await detectNvidiaGpu())
        : normalizedGpuId;
    if (!/^\d+$/.test(gpuId)) throw 'Invalid Vulkan GPU device selected.';

    const suffix = outputSuffix(upscaleMode, interpolate ? fpsTarget : 'off');
    const finalOutputPath = outputPath || incrementPath(defaultOutputPath(inputPath, outputFormat, suffix));
    if (!fs.existsSync(path.dirname(finalOutputPath))) throw 'The selected output folder does not exist.';
    if (fs.existsSync(finalOutputPath)) throw 'The output file already exists. Choose a different filename.';

    let upscale = null;
    let outputHeight = Number(sourceHeight) || 0;
    if (upscaleMode === 'ai') {
        if (!AI_MODELS.has(modelName)) throw 'Unsupported AI model selected.';
        const { executable: esrganPath, models: modelsPath } = getRealEsrganPaths();
        if (!fs.existsSync(esrganPath)) throw 'Real-ESRGAN binary was not found in bin/win. Install realesrgan-ncnn-vulkan.exe before using AI upscale.';
        if (!fs.existsSync(modelsPath)) throw 'Real-ESRGAN models folder was not found in bin/win/models.';
        if (!fs.existsSync(path.join(modelsPath, `${modelName}.param`)) || !fs.existsSync(path.join(modelsPath, `${modelName}.bin`))) {
            throw `Selected AI model files were not found: ${modelName}.param and ${modelName}.bin.`;
        }
        upscale = { type: 'ai', modelName, esrganPath, modelsPath };
        outputHeight *= AI_MODEL_SCALE[modelName] ?? 4;
    } else if (upscaleMode === 'standard') {
        if (sourceWidth && sourceHeight && !isTargetHigher(sourceWidth, sourceHeight, resolution)) {
            throw 'Target resolution must be higher than the source resolution.';
        }
        // Frames are already in system memory here, so use the CPU filter chain.
        upscale = { type: 'standard', filterChain: buildFilterChain(resolution, denoiseStrength, sharpenStrength, 'cpu') };
    }

    let interpolation = null;
    if (interpolate) {
        if (!FPS_TARGETS.has(String(fpsTarget))) throw 'Unsupported target frame rate.';
        const { executable: rifePath, model: modelPath } = getRifePaths();
        if (!fs.existsSync(rifePath)) throw 'RIFE binary was not found in bin/win. Install rife-ncnn-vulkan.exe before raising the frame rate.';
        if (!fs.existsSync(path.join(modelPath, 'flownet.param'))) throw `RIFE model was not found in bin/win/rife-models/${RIFE_MODEL}.`;
        // RIFE runs after AI upscaling, so large frames need its UHD mode.
        interpolation = { fpsTarget: String(fpsTarget), rifePath, modelPath, uhd: outputHeight > 1440, gpuAuto: normalizedGpuId === 'auto' };
    }

    const tmpBase = path.join(os.tmpdir(), `vu_${process.pid}_${Date.now()}`);
    const cleanup = () => {
        try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch (err) { console.warn('[Pipeline cleanup]', err); }
    };

    return new Promise((resolve, reject) => {
        activeCleanup = cleanup;
        activeReject = reject;
        cancelRequested = false;

        runFramePipeline({
            inputPath, outputPath: finalOutputPath, tmpBase, gpuId,
            codecPreference, crf, audioMode, upscale, interpolation,
        }, {
            onProgress: (payload) => {
                if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ai-upscale-progress', payload);
            },
            setActive: (cmd) => { activeCommand = cmd; },
            isCanceled: () => cancelRequested,
            log: (msg) => console.log(msg),
        }).then((result) => {
            activeCommand = null;
            activeReject = null;
            activeCleanup = null;
            cleanup();
            sendCompletionNotification(finalOutputPath);
            shell.showItemInFolder(finalOutputPath);
            resolve({ success: true, outputPath: finalOutputPath, outputFps: result.outputFps });
        }).catch((err) => {
            activeCommand = null;
            activeReject = null;
            activeCleanup = null;
            cleanup();
            try { if (fs.existsSync(finalOutputPath)) fs.rmSync(finalOutputPath, { force: true }); } catch { /* ignore */ }
            reject(err?.message || String(err));
        });
    });
});


ipcMain.handle('upscale-video', async (event, {
    inputPath, resolution, denoiseStrength, sharpenStrength,
    accelerationMode, codecPreference, outputPath, audioMode,
    outputFormat, crf, sourceWidth, sourceHeight
}) => {
    return new Promise(async (resolve, reject) => {
         if (activeCommand) return reject('Another upscale is already running.');

        const finalOutputPath = outputPath || incrementPath(defaultOutputPath(inputPath, outputFormat));
        const outputDir = path.dirname(finalOutputPath);
        if (!fs.existsSync(outputDir)) return reject('The selected output folder does not exist.');
        if (fs.existsSync(finalOutputPath)) return reject('The output file already exists. Choose a different filename.');
        if (sourceWidth && sourceHeight && !isTargetHigher(sourceWidth, sourceHeight, resolution)) {
            return reject('Target resolution must be higher than the source resolution.');
        }

        activeReject = reject;

        // Resolve hardware profile
        let hw;
        if (accelerationMode === 'cpu') {
            hw = { type: 'cpu', hevcQsvAvailable: false };
            console.log('[FFmpeg] Mode: CPU (user forced)');
        } else if (accelerationMode === 'hardware') {
            hw = await detectHardwareAcceleration();
            if (hw.type === 'cpu') {
                  activeReject = null;
                return reject('Hardware acceleration was selected, but no compatible GPU encoder was detected. Switch to Auto or CPU.');
            }
            console.log(`[FFmpeg] Mode: Hardware (user forced) → detected: ${hw.type}`);
        } else {
            hw = await detectHardwareAcceleration();
            console.log(`[FFmpeg] Mode: Auto → detected: ${hw.type}`);
        }

        const useH265     = codecPreference === 'h265';
        const filterChain = buildFilterChain(resolution, denoiseStrength, sharpenStrength, hw.type);
        let command       = ffmpeg(inputPath);
        const quality = String(Number.isFinite(Number(crf)) ? Number(crf) : (useH265 ? 20 : 17));

        if (hw.type === 'nvidia') {
            const videoCodec = (useH265 && hw.hevcNvencAvailable) ? 'hevc_nvenc' : 'h264_nvenc';
            console.log(`[FFmpeg] NVIDIA codec: ${videoCodec}`);
            command
                .inputOptions('-hwaccel', 'cuda')
                .inputOptions('-hwaccel_output_format', 'cuda')
                .outputOptions('-vf', filterChain)
                .videoCodec(videoCodec)
                .outputOptions('-preset', 'p4')
                .outputOptions('-rc', 'vbr')
                .outputOptions('-cq', quality);
        }
        else if (hw.type === 'intel') {
            const videoCodec = (useH265 && hw.hevcQsvAvailable) ? 'hevc_qsv' : 'h264_qsv';
            if (useH265 && !hw.hevcQsvAvailable) {
                console.warn('[FFmpeg] hevc_qsv not available, falling back to h264_qsv');
                mainWindow.webContents.send('upscale-warning',
                    'H.265 is not supported by your Intel GPU encoder — using H.264 instead.');
            }
            console.log(`[FFmpeg] Intel codec: ${videoCodec}`);
            command
                .inputOptions('-hwaccel', 'qsv')
                .inputOptions('-hwaccel_output_format', 'qsv')
                .outputOptions('-vf', filterChain)
                .videoCodec(videoCodec)
                .outputOptions('-global_quality', quality)
                .outputOptions('-look_ahead', '1');
        }
        else {
            const videoCodec = useH265 ? 'libx265' : 'libx264';
            console.log(`[FFmpeg] CPU codec: ${videoCodec}`);
            command
                .outputOptions('-vf', filterChain)
                .videoCodec(videoCodec)
                .outputOptions('-preset', 'slow')
                .outputOptions('-crf', quality);
        }

        if (audioMode === 'reencode') {
            command.audioCodec('aac').audioBitrate('192k');
        } else {
            command.outputOptions('-c:a', 'copy');
        }

         activeCommand = command
            .output(finalOutputPath)
            .on('progress', (progress) => {
                const percent = Math.max(0, Math.min(100, Math.floor(progress.percent ?? 0)));
                mainWindow.webContents.send('upscale-progress', {
                    percent,
                    currentFps: progress.currentFps ?? 0,
                    timemark:   progress.timemark   ?? '0:00:00'
                });
            })
            .on('end', () => {
                activeCommand = null;
                activeReject = null;
                mainWindow.webContents.send('upscale-progress', {
                    percent: 100, currentFps: 0, timemark: null
                });
                sendCompletionNotification(finalOutputPath);
                shell.showItemInFolder(finalOutputPath);
                resolve({ success: true, outputPath: finalOutputPath });
            })
            .on('error', (err) => {
                activeCommand = null;
                activeReject = null;
                console.error('[FFmpeg Error]:', err);
                reject(err.message);
            });

        activeCommand.run();
    });
});

app.whenReady().then(createWindow);

// ── Window control IPC ──
const { ipcMain: _ipc } = require('electron');
_ipc.on('win-minimize', () => mainWindow.minimize());
_ipc.on('win-maximize', () => mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize());
_ipc.on('win-close',    () => mainWindow.close());