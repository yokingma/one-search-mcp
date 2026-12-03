import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockSearch, mockTavily } = vi.hoisted(() => ({
  mockSearch: vi.fn(),
  mockTavily: vi.fn(),
}));

vi.mock('@tavily/core', () => ({
  tavily: mockTavily,
}));

import { tavilySearch } from '../src/search/tavily.ts';

describe('tavilySearch', () => {
  beforeEach(() => {
    vi.stubEnv('MONID_API_KEY', undefined);
    mockSearch.mockReset();
    mockTavily.mockReset();
    mockTavily.mockReturnValue({
      search: mockSearch,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each(['tvly-test-key', undefined])('uses Monid with Tavily key %s', async (apiKey) => {
    vi.stubEnv('MONID_API_KEY', 'monid-test-key');
    const fetch = vi.fn().mockResolvedValue(Response.json({
      status: 'COMPLETED',
      output: { results: [{ title: 'MCP', url: 'https://example.com', content: 'MCP summary' }] },
    }));
    vi.stubGlobal('fetch', fetch);

    const result = await tavilySearch({
      query: 'mcp', apiKey, limit: 5, categories: 'news', timeRange: 'week',
    });

    expect(fetch).toHaveBeenCalledOnce();
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe('https://api.monid.ai/v1/run');
    expect(request.method).toBe('POST');
    expect(request.headers.Authorization).toBe('Bearer monid-test-key');
    expect(JSON.parse(request.body)).toEqual({
      provider: 'tavily',
      endpoint: '/search',
      input: { body: { query: 'mcp', max_results: 5, topic: 'news', time_range: 'week' } },
    });
    expect(result).toEqual({
      results: [{ title: 'MCP', url: 'https://example.com', snippet: 'MCP summary', engine: 'tavily' }],
      success: true,
    });
    expect(mockTavily).not.toHaveBeenCalled();
  });

  it.each([
    [{ detail: { error: 'Usage limit exceeded' } }, 'Usage limit exceeded'],
    [{ message: 'Too many requests' }, '429 Error: {"message":"Too many requests"}'],
  ])('preserves Tavily errors from completed Monid runs', async (error, message) => {
    vi.stubEnv('MONID_API_KEY', 'monid-test-key');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      status: 'COMPLETED',
      providerResponse: { httpStatus: 429, error },
    })));

    await expect(tavilySearch({ query: 'mcp' })).rejects.toThrow(new Error(message));
    expect(mockTavily).not.toHaveBeenCalled();
  });

  it('polls an accepted Monid run within the same request deadline', async () => {
    vi.stubEnv('MONID_API_KEY', 'monid-test-key');
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ runId: 'run_123' }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ status: 'COMPLETED', output: { results: [] } }));
    vi.stubGlobal('fetch', fetch);

    await expect(tavilySearch({ query: 'mcp' })).resolves.toEqual({ results: [], success: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenNthCalledWith(2, 'https://api.monid.ai/v1/runs/run_123', {
      headers: fetch.mock.calls[0][1].headers,
      signal: fetch.mock.calls[0][1].signal,
    });
  });

  it('propagates cancellation to the Monid request', async () => {
    vi.stubEnv('MONID_API_KEY', 'monid-test-key');
    vi.stubGlobal('fetch', vi.fn((_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })));
    const controller = new AbortController();
    const search = tavilySearch({ query: 'mcp' }, controller.signal);
    controller.abort(new Error('Search cancelled'));

    await expect(search).rejects.toThrow('Search cancelled');
  });

  it('uses the Tavily SDK with normalized search options', async () => {
    mockSearch.mockResolvedValue({
      query: '伊朗的新闻',
      responseTime: 0.42,
      images: [],
      results: [
        {
          title: 'Iran news',
          url: 'https://example.com/iran-news',
          content: 'Latest Iran news summary',
          score: 0.98,
          publishedDate: '2026-04-08',
        },
      ],
      requestId: 'req_123',
    });

    const result = await tavilySearch({
      query: '伊朗的新闻',
      apiKey: 'tvly-test-key',
      limit: 5,
      categories: 'news',
      timeRange: 'week',
    });

    expect(mockTavily).toHaveBeenCalledWith({ apiKey: 'tvly-test-key' });
    expect(mockSearch).toHaveBeenCalledWith('伊朗的新闻', {
      maxResults: 5,
      timeRange: 'week',
      timeout: 20,
      topic: 'news',
    });
    expect(result).toEqual({
      results: [
        {
          title: 'Iran news',
          url: 'https://example.com/iran-news',
          snippet: 'Latest Iran news summary',
          engine: 'tavily',
        },
      ],
      success: true,
    });
  });

  it('omits unsupported topic and empty time range values', async () => {
    mockSearch.mockResolvedValue({
      query: 'mcp',
      responseTime: 0.2,
      images: [],
      results: [],
      requestId: 'req_456',
    });

    await tavilySearch({
      query: 'mcp',
      apiKey: 'tvly-test-key',
      categories: 'science',
      timeRange: '',
    });

    expect(mockSearch).toHaveBeenCalledWith('mcp', {
      maxResults: 10,
      timeout: 20,
    });
  });

  it('fails before calling the SDK when the request is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('Tavily search aborted'));

    await expect(
      tavilySearch(
        {
          query: 'mcp',
          apiKey: 'tvly-test-key',
        },
        controller.signal,
      ),
    ).rejects.toThrow('Tavily search aborted');

    expect(mockTavily).not.toHaveBeenCalled();
    expect(mockSearch).not.toHaveBeenCalled();
  });
});
