# Known limitations & roadmap

## Limitations (current)

- **HEVC/H.265 live channels on iPhone:** the remux copies video into MPEG-TS segments. Safari needs HEVC in fMP4 with the `hvc1` tag. Fix: probe the codec, and for HEVC use `-hls_segment_type fmp4 -tag:v hvc1`.
- **VOD remux seeking (mkv/avi/ts files):** the event playlist only covers what ffmpeg has produced so far, so you can't seek past that point. Resume works through `-ss`. Fix: generate a full VOD playlist from the probed duration, or restart the session at the seek target.
- **Catch-up:** uses `tv_archive.create_link` with `auto /media/<program_id>.mpg`. Some providers use other schemes, such as flussonic `utc`/`lutc`.
- **EPG source:** only the portal's own EPG is used. There's no XMLTV import yet.
- **Parental lock:** `censored` categories and channels are stored but not PIN-protected.
- **Single stream per portal:** enforced on purpose, since providers usually allow one stream per MAC. Multi-view would need several MACs or providers that allow it.
- **No offline/service worker:** the PWA needs the server to be reachable.
- **Portal passwords** are stored in plain text in SQLite.
- **No recording / DVR.**

## Next steps (suggested order)

1. HEVC-aware remux (ffprobe → fMP4 segments).
2. XMLTV EPG URL per portal, mapped via `xmltv_id`.
3. Seekable VOD remux.
4. Parental PIN for censored groups.
5. Channel reordering and custom favorites lists. TiviMate supports multiple favorites lists.
6. TV remote / keyboard navigation polish for big screens (focus rings, arrow navigation in lists and the guide).
7. Picture-in-picture preview while browsing the guide on desktop.
8. A per-portal "stream mode" setting (force remux / force direct) for problem providers.
