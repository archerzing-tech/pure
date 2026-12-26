// src/ui/__tests__/lottiePlayer.test.ts
import { describe, it, expect } from 'bun:test';
import { isLottieSource } from '../lottiePlayer';

describe('isLottieSource', () => {
  it('recognizes .lot and .lottie paths, URLs and data URLs', () => {
    expect(isLottieSource('/tmp/anim.lot')).toBe(true);
    expect(isLottieSource('anim.LOT?cache=1')).toBe(true);
    expect(isLottieSource('https://example.com/a.lottie#frag')).toBe(true);
    expect(isLottieSource('data:video/lottie+json;base64,AAAA')).toBe(true);
  });

  it('leaves ordinary images and disallowed schemes alone', () => {
    expect(isLottieSource('/tmp/pic.webp')).toBe(false);
    expect(isLottieSource('https://example.com/pic.png')).toBe(false);
    expect(isLottieSource('data:image/png;base64,AAAA')).toBe(false);
    expect(isLottieSource('javascript:alert(1)')).toBe(false);
    expect(isLottieSource('')).toBe(false);
  });
});
