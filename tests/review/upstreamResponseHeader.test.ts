import { describe, expect, it } from 'vitest';

import { readUpstreamHeader } from '@/lib/review/upstreamResponseHeader';

describe('readUpstreamHeader', () => {
  it('reads Fetch Headers, which Object.entries cannot see', () => {
    const headers = new Headers({
      'Content-Range': 'bytes 0-1023/751059',
      'Content-Length': '1024',
    });
    expect(Object.entries(headers)).toEqual([]);
    expect(readUpstreamHeader(headers, 'content-range')).toBe('bytes 0-1023/751059');
    expect(readUpstreamHeader(headers, 'Content-Length')).toBe('1024');
  });

  it('reads a plain object case-insensitively', () => {
    expect(readUpstreamHeader({ 'Accept-Ranges': 'bytes' }, 'accept-ranges')).toBe('bytes');
  });
});
