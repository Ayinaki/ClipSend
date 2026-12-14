# Changelog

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
