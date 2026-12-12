import { useEffect, useState, type RefObject } from 'react';
import { IconAirplay, IconPip } from './Icons';

/** Safari's extras on <video> (AirPlay picker and presentation modes). */
type SafariVideo = HTMLVideoElement & {
  webkitShowPlaybackTargetPicker?: () => void;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
  webkitPresentationMode?: string;
};

const PIP = 'picture-in-picture';

/**
 * This device's choice (Settings): may AirPlay send the video to the TV? Then the TV loads the stream from
 * this server itself, which works only for a TV that can reach it (e.g. an Apple TV with Tailscale). iOS
 * does that during Screen Mirroring too, so on any other TV the video failed to play ("could not be decoded").
 * Off (the default): iOS keeps the video on the phone and Screen Mirroring shows it like the rest of the screen.
 */
export const AIRPLAY_KEY = 'lumen.airplay';
export const airplayToTv = () => localStorage.getItem(AIRPLAY_KEY) === '1';

function safariPip(v: SafariVideo): boolean {
  return Boolean(v.webkitSupportsPresentationMode?.(PIP));
}

function canPip(v: SafariVideo): boolean {
  return safariPip(v) || Boolean(document.pictureInPictureEnabled && v.requestPictureInPicture);
}

function togglePip(v: SafariVideo) {
  if (safariPip(v)) {
    v.webkitSetPresentationMode!(v.webkitPresentationMode === PIP ? 'inline' : PIP);
  } else if (document.pictureInPictureElement) {
    document.exitPictureInPicture().catch(() => {});
  } else {
    v.requestPictureInPicture().catch(() => {});
  }
}

/**
 * AirPlay (when this device sends the video to the TV, see airplayToTv; wherever Safari offers the picker:
 * iOS doesn't always report nearby receivers to Home Screen apps, so the button doesn't wait for that) and
 * picture in picture (where supported).
 */
export function CastButtons({ videoRef }: { videoRef: RefObject<HTMLVideoElement | null> }) {
  const [airplay, setAirplay] = useState(false);
  const [pip, setPip] = useState(false);

  useEffect(() => {
    const v = videoRef.current as SafariVideo | null;
    if (!v) return;
    setPip(canPip(v));
    setAirplay(airplayToTv() && Boolean(v.webkitShowPlaybackTargetPicker));
  }, [videoRef]);

  const video = () => videoRef.current as SafariVideo;
  return (
    <>
      {airplay && (
        <button className="icon-btn" onClick={() => video().webkitShowPlaybackTargetPicker!()} aria-label="AirPlay" title="AirPlay to a TV">
          <IconAirplay />
        </button>
      )}
      {pip && (
        <button className="icon-btn" onClick={() => togglePip(video())} aria-label="Picture in picture" title="Picture in picture">
          <IconPip />
        </button>
      )}
    </>
  );
}
