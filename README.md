# Video Upscaler

A Windows desktop app for upscaling videos and raising their frame rate. It is built with Electron and uses FFmpeg for standard upscaling, [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) for AI upscaling, and [RIFE](https://github.com/nihui/rife-ncnn-vulkan) for AI frame interpolation.

## Features

- **Standard upscaling** to 720p, 1080p or 4K with Lanczos scaling, plus adjustable denoise (`hqdn3d`) and sharpen (`unsharp`) filters.
- **Hardware acceleration** that detects NVIDIA (NVENC / CUDA) and Intel (Quick Sync) encoders, with Auto, GPU and CPU modes.
- **AI upscaling** with Real-ESRGAN models:
  - Real-ESRGAN x4 (photo / live action)
  - Real-ESRGAN x4 Anime
  - Anime Video v3 at 2×, 3× and 4×
- **AI frame interpolation** with RIFE v4.6: 2×, 3× or 4× the source frame rate, or a fixed 30, 60 or 120 fps. It can run on its own or after upscaling.
- **H.265 or H.264** output with a CRF quality slider (14 to 30).
- **Audio** copied as-is or re-encoded to AAC 192k.
- **Output format**: keep the source container, or force MP4 or MKV.
- File info (resolution, duration, frame rate), live progress, cancel, a desktop notification when done, and the output folder opens automatically.
- Supported inputs: MP4, MOV, AVI, MKV and WebM.

## Requirements

- Windows 10 or 11 (the AI tools and packaged build are Windows binaries)
- [Node.js](https://nodejs.org/) 20 or newer and npm
- A Vulkan-capable GPU for AI upscaling and frame interpolation (NVIDIA, AMD or Intel)

FFmpeg and ffprobe are installed automatically through npm (`ffmpeg-static` and `@ffprobe-installer/ffprobe`) for development.

## Getting started

```bash
git clone https://github.com/Tiwongebn/video-upscaler.git
cd video-upscaler
npm install
npm start
```

Standard upscaling works right after `npm install`. The AI features need the extra tools below.

### Setting up the AI tools

The AI features run the ncnn-Vulkan builds of Real-ESRGAN and RIFE. They are not in the repository (`bin/` is git-ignored), so download them and place them like this:

```
bin/
└── win/
    ├── realesrgan-ncnn-vulkan.exe
    ├── models/
    │   ├── realesrgan-x4plus.bin / .param
    │   ├── realesrgan-x4plus-anime.bin / .param
    │   └── realesr-animevideov3-x2/x3/x4.bin / .param
    ├── rife-ncnn-vulkan.exe
    └── rife-models/
        └── rife-v4.6/
            ├── flownet.bin
            └── flownet.param
```

1. **Real-ESRGAN**: download the Windows `realesrgan-ncnn-vulkan` zip from the [Real-ESRGAN releases](https://github.com/xinntao/Real-ESRGAN/releases). Copy `realesrgan-ncnn-vulkan.exe` (and any `.dll` files next to it) into `bin/win/`, and its `models` folder into `bin/win/models/`.
2. **RIFE**: download the Windows zip from the [rife-ncnn-vulkan releases](https://github.com/nihui/rife-ncnn-vulkan/releases). Copy `rife-ncnn-vulkan.exe` (and any `.dll` files) into `bin/win/`, and the `rife-v4.6` model folder into `bin/win/rife-models/rife-v4.6/`.

The app checks for these files before it starts an AI job and shows a clear error if something is missing.

For packaged builds, the app also reads `ffmpeg.exe` and `ffprobe.exe` from `bin/win/`, so copy those there before building.

## Usage

1. Choose a source video. Its resolution, duration and frame rate appear under **File info**.
2. Pick an **Upscale Method**:
   - **Standard**: FFmpeg scaling to the selected **Resolution**, with denoise and sharpen.
   - **AI**: Real-ESRGAN with the selected **Model**. The output size is the source size times the model's scale.
   - **Off**: keep the original resolution (useful for frame rate only).
3. Optionally set **Frame Rate (AI interpolation)**.
4. Choose codec, quality, audio and output format, and optionally a custom output path.
5. Click **Upscale Video**.

By default the output is saved next to the source with a suffix such as `_upscaled` or `_upscaled_60fps`. Existing files are never overwritten; a number is added instead.

### GPU device

Real-ESRGAN and RIFE use a Vulkan device ID. **Auto** picks device 1 when an NVIDIA GPU is found (on many hybrid laptops the integrated GPU is device 0) and device 0 otherwise. If AI jobs run on the wrong GPU, choose the device manually.

## How it works

- **Standard mode** is a single FFmpeg pass with a scale and filter chain, using CUDA, Quick Sync or CPU encoders.
- **AI and frame-rate modes** use a frame pipeline (`frame-pipeline.js`):
  1. Probe the video and extract frames to a temp folder.
  2. Upscale the frames with Real-ESRGAN (AI mode).
  3. Generate in-between frames with RIFE (frame-rate mode; UHD mode is used for output above 1440p).
  4. Re-encode the frames with `libx264` or `libx265` and mux the original audio back in.

  Temporary frames are deleted when the job finishes or is canceled. AI jobs need free disk space for the extracted frames, which can be large for long or high-resolution videos.

## Project structure

| File | Purpose |
| --- | --- |
| `main.js` | Electron main process: window, hardware detection, FFmpeg upscaling, IPC handlers |
| `frame-pipeline.js` | Frame extract, Real-ESRGAN, RIFE and encode pipeline (no Electron dependency) |
| `renderer.js` | UI logic and progress display |
| `index.html` / `style.css` | App layout and styling, with a custom title bar |

## Building

```bash
npm run build
```

This uses `electron-builder` to make a Windows NSIS installer. Everything in `bin/` is bundled into the app's resources, so set up the AI tools and FFmpeg binaries first.

## License

ISC (as set in `package.json`). Real-ESRGAN, RIFE and FFmpeg are distributed under their own licenses.
