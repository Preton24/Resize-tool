# Resize tool

Batch-crop and resize images and videos to exact pixel sizes for App Store / Apple Ads assets. Every output is checked with ffprobe; any that fails is deleted.

## Requirements
- Node.js 18+
- ffmpeg + ffprobe

## Run
```sh
npm install
npm start   # open http://localhost:3000
```

## Use
1. Drop files or folders (folder structure is kept).
2. Pick preset sizes or add a custom `W x H`.
3. Choose a mode (Cover / Fit / Stretch) and a crop anchor.
4. Process. Results are saved in the **History** panel, where you can download single files or a zip.

Nothing is stored on the server. Uploads and outputs sit in a temp folder only while processing, and are deleted
once the browser has them (or after an hour). History lives in your browser (IndexedDB) until you delete it.
Images are saved without alpha. Videos are H.264 MP4 at 30 fps with no audio, and their length is never changed.

Edit `presets.json` to change the size presets (just reload the page).
