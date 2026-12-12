import { act, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { AIRPLAY_KEY, CastButtons } from '../../src/components/CastButtons';

function Harness({ setup }: { setup?: (v: HTMLVideoElement) => void }) {
  const ref = useRef<HTMLVideoElement>(null);
  return (
    <div>
      <video
        ref={(v) => {
          ref.current = v;
          if (v) setup?.(v);
        }}
      />
      <CastButtons videoRef={ref} />
    </div>
  );
}
const video = () => document.querySelector('video') as any;
const setDoc = (props: Record<string, unknown>) => {
  for (const [k, v] of Object.entries(props)) Object.defineProperty(document, k, { configurable: true, value: v });
};

afterEach(() => {
  localStorage.clear();
  for (const k of ['pictureInPictureEnabled', 'pictureInPictureElement', 'exitPictureInPicture']) delete (document as any)[k];
});

test('nothing is shown without AirPlay or picture-in-picture support', () => {
  render(<Harness />);
  expect(screen.queryByRole('button')).toBeNull();
});

test('without a video element nothing happens', () => {
  function NoVideo() {
    const ref = useRef<HTMLVideoElement>(null);
    return <CastButtons videoRef={ref} />;
  }
  render(<NoVideo />);
  expect(screen.queryByRole('button')).toBeNull();
});

test('AirPlay shows wherever Safari has the picker, and opens it, when this device sends video to the TV', () => {
  const picker = vi.fn();
  localStorage.setItem(AIRPLAY_KEY, '1');
  render(<Harness setup={(v) => Object.assign(v, { webkitShowPlaybackTargetPicker: picker })} />);
  fireEvent.click(screen.getByLabelText('AirPlay'));
  expect(picker).toHaveBeenCalled();
});

test('AirPlay hidden by default: Screen Mirroring shows the video instead (most TVs cannot reach the server)', () => {
  render(<Harness setup={(v) => Object.assign(v, { webkitShowPlaybackTargetPicker: vi.fn() })} />);
  expect(screen.queryByLabelText('AirPlay')).toBeNull();
});

test('Safari picture in picture toggles the presentation mode', () => {
  const set = vi.fn(function (this: any, m: string) {
    this.webkitPresentationMode = m;
  });
  render(
    <Harness
      setup={(v) =>
        Object.assign(v, {
          webkitSupportsPresentationMode: (m: string) => m === 'picture-in-picture',
          webkitSetPresentationMode: set,
          webkitPresentationMode: 'inline',
        })
      }
    />,
  );
  const btn = screen.getByLabelText('Picture in picture');
  fireEvent.click(btn);
  fireEvent.click(btn);
  expect(set.mock.calls.map((c) => c[0])).toEqual(['picture-in-picture', 'inline']);
});

test('standard picture in picture: enter, and leave when already in it (errors ignored)', async () => {
  const request = vi.fn(() => Promise.reject(new Error('no')));
  const exit = vi.fn(() => Promise.reject(new Error('no')));
  setDoc({
    pictureInPictureEnabled: true,
    pictureInPictureElement: null,
    exitPictureInPicture: exit,
  });
  render(<Harness setup={(v) => Object.assign(v, { requestPictureInPicture: request })} />);
  fireEvent.click(screen.getByLabelText('Picture in picture'));
  expect(request).toHaveBeenCalled();
  setDoc({ pictureInPictureElement: video() });
  fireEvent.click(screen.getByLabelText('Picture in picture'));
  expect(exit).toHaveBeenCalled();
  await Promise.resolve();
});

test('pictureInPictureEnabled without the method is not enough', () => {
  setDoc({ pictureInPictureEnabled: true });
  render(<Harness setup={(v) => Object.assign(v, { requestPictureInPicture: undefined })} />);
  expect(screen.queryByLabelText('Picture in picture')).toBeNull();
});
