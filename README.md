# Resize tool

Crops and resizes images and videos to **exact** pixel sizes for App Store / Apple Ads assets.
It checks every output with ffprobe and marks it ✗ if anything is wrong.

## Requirements
- Node.js 18+
- ffmpeg + ffprobe (uses `/opt/homebrew/bin` if present, otherwise your `PATH`)

## Run
```sh
npm install
npm start          # then open http://localhost:3000
```

## Use
1. **Drop** files or whole folders (or use *Choose files / Choose folder*). Folder structure is kept
   (`en/`, `de/`, `ja/` …). Each file shows its real source size (from ffprobe), and a ⚠ when it is
   smaller than a selected size (it still gets processed, but upscaled assets look soft).
2. **Sizes**: click preset chips (select as many as you like) or add a custom `W x H`.
3. **Mode**: *Cover* (fill and crop, the default), *Fit* (pad with the colour), *Stretch*.
   The colour is also used behind transparent areas of images.
4. **Crop anchor**: center / top / bottom / left / right. In Fit mode it sets where the image sits.
5. **Process**: files run one at a time with progress shown. Each output lists its measured size
   and ✓/✗. Then use **Download all (.zip)**.

Outputs go to `output/<run-timestamp>/<WxH>/<original folders>/<name>.png|.jpg|.mp4`, for example
`output/2026-12-02_22-36-28/886x1920/de/preview.mp4`.
The zip has the same layout.

## Presets
Edit `presets.json` (a list of `{ "name": ..., "sizes": ["WxH", ...], "note": "optional hint" }`) and reload the page.
No restart is needed.

## What it does to files
| | |
|---|---|
| Cover | `scale=W:H:force_original_aspect_ratio=increase:flags=lanczos,crop=W:H:<anchor>,setsar=1` |
| Fit | `scale=...=decrease`, then `pad=W:H:<anchor>:color` |
| Stretch | `scale=W:H` |
| Images | PNG (or JPG), flattened onto the colour, `format=rgb24`, so there is **no alpha channel** |
| Videos | MP4, H.264 High, yuv420p, crf 16, preset slow, `+faststart`, no forced level (x264 picks it, e.g. 5.1 for 3840x1646), always exactly 30 fps (Apple header/search videos must be 30 or 60; 24/25 fps sources get frames repeated), BT.709 SDR colour tags, length never changed |
| Audio | removed (`-an`) by default; *Add silent audio track* adds anullsrc stereo 44.1 kHz AAC 256k with `-shortest` |

## Checks after each output
- width × height is exactly the requested size
- images: no alpha pixel format
- videos: exactly 30 fps, no audio (or a silent track when that option is on), duration within 0.1 s of the source (a ⚠ if not), and a ⚠ if the length is outside Apple's limits (header/search 5–30 s, app previews 15–30 s). Videos are never trimmed.

An output that fails a check is **deleted**, so a bad asset can never end up in the folder or the zip.
Video sizes must be even (an H.264/yuv420p rule). Every Apple preset is even.

## API (if you want to script it)
- `POST /api/upload`: multipart `files[]` + `paths` (a JSON array of relative paths) + optional `uploadId` → `{ uploadId, files }`
- `POST /api/process`: JSON `{ uploadId, sizes: ["886x1920"], mode, anchor, color: "#ffffff", imageFormat: "png"|"jpg", silentAudio }` → `{ jobId, outDir }`
- `GET /api/jobs/:id`: status of each output · `GET /api/jobs/:id/zip`: the zip
