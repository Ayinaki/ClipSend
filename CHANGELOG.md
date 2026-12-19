# Changelog

## 2.7.0 - 2026-12-19

- Export Queue: add the current Trim range as a job, change the target size, format or resolution, and add more. Multi-range edits, merges and clips from other files join the same queue, and Start Queue saves each file to your default export folder.
- Fast cut copies the video and audio without re-encoding, so a trim saves in seconds. The cut lands on the nearest keyframe.
- Match loudness in Settings levels exported audio to -16 LUFS so clips from different sources play at the same volume. Off by default.
- Type a handle in the Watermark panel to use it as a text watermark.
- Your merge is saved as you edit it and offered back the next time you open ClipSend.
- Export Complete has Export Another Size, which keeps the trim and opens the target size picker.
- Tighten and Remove Dead Air show progress, can be cancelled and can be undone. Remove Dead Air scans only the In to Out range, and the silence preset and room tone padding are remembered.
- The title bar shows the export phase and the time left.
- A wider sidebar, one row per export setting, and clearer light theme contrast.
- Multi-Trim stays clickable with GIF selected, and export progress reaches Done at 100 percent.

## 2.6.7 - 2026-12-14

- Timelapse cropping works on videos the preview cannot play directly, like AVI files.
- Loading another video in Timelapse no longer keeps the previous file's crop.
- Also included from 2.6.6: a long recording loads in Trim straight away instead of showing a blank stage.

## 2.6.6 - 2026-12-14

- Timelapse can crop: the same crop box, drag handles and presets as Trim, cut before the speed change, with the output at the cropped size.
- A long recording opens in Trim straight away instead of showing a blank preview while the whole file is copied into the temp folder. A single-audio MP4 or WebM is played as it is.
- The mode switcher fits its three labels again, and switching to Timelapse stops Trim playback.

## 2.6.5 - 2026-12-14

- Timelapse turns one long recording into one short file: pick 10x, 30x, 60x or 120x, or type your own speed, and see how long the result will be before it starts.
- The audio track is dropped by default because sped-up speech is noise. Tick Keep audio to get the sped-up track instead.
- A ten hour recording streams through the encode without filling memory, shows progress, and stops at once when you cancel.
