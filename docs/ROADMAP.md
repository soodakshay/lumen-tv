# Known limitations & roadmap

## Limitations (current)

- **HEVC/H.265 live channels on iPhone:** the remux copies video into MPEG-TS segments. Safari needs HEVC in fMP4 with the `hvc1` tag. Fix: probe the codec, and for HEVC use `-hls_segment_type fmp4 -tag:v hvc1`.
- **VOD remux seeking (mkv/avi/ts files):** the event playlist only covers what ffmpeg has produced so far, so you can't seek past that point. Resume works through `-ss`. Fix: generate a full VOD playlist from the probed duration, or restart the session at the seek target.
- **Catch-up:** uses `tv_archive.create_link` with `auto /media/<program_id>.mpg`. Some providers use other schemes, such as flussonic `utc`/`lutc`.
- **EPG source:** only the portal's own EPG is used. There's no XMLTV import yet.
- **Parental lock:** `censored` categories and channels are stored but not PIN-protected.
- **Single stream per portal:** enforced on purpose, since providers usually allow one stream per MAC. Multi-view would need several MACs or providers that allow it.
- **Offline:** only downloads saved on the device (Save offline) play without the server; browsing needs it.
- **Portal passwords** are stored in plain text in SQLite.
- **Recording** needs the provider's stream for the whole program: with one stream per MAC, watching something else during a recording can cut it (it reconnects, leaving a gap). No series rules ("record every episode") yet.
- **Live captions:** English only, not for live TV, and not shown in iOS native fullscreen. Needs a few CPU cores.
- **Subtitles** inside server-converted (remuxed) streams aren't offered; only those the player sees natively.

## Next steps (suggested order)

1. HEVC-aware remux (ffprobe → fMP4 segments).
2. Series recording rules and a recording conflict warning when two overlap.
3. Captions for live TV and in more languages (multilingual whisper model).
4. XMLTV EPG URL per portal, mapped via `xmltv_id`.
5. Seekable VOD remux.
6. Parental PIN for censored groups.
7. Channel reordering and custom favorites lists. TiviMate supports multiple favorites lists.
8. TV remote / keyboard navigation polish for big screens (focus rings, arrow navigation in lists and the guide).
9. Picture-in-picture preview while browsing the guide on desktop.
10. A per-portal "stream mode" setting (force remux / force direct) for problem providers.
