/**
 * Tavily Search API
 * @reference https://docs.tavily.com/documentation/quickstart
 */
import { setTimeout as delay } from 'node:timers/promises';
import { tavily, type TavilySearchOptions, type TavilySearchResponse } from '@tavily/core';
import { ISearchRequestOptions, ISearchResponse } from '../interface.js';
import { searchLogger } from './logger.js';

const MONID_API_URL = 'https://api.monid.ai';
const MONID_FAILURE_STATUSES = new Set(['FAILED', 'TIMED_OUT', 'STOPPED', 'BLOCKED']);

interface MonidTavilyRun {
  runId?: string;
  status?: string;
  output?: Pick<TavilySearchResponse, 'results'>;
  providerResponse?: { httpStatus: number; error?: { detail?: { error?: string } } };
}

const DEFAULT_TIMEOUT_MS = 20000;
const VALID_TAVILY_TOPICS = new Set(['general', 'news', 'finance']);
const VALID_TAVILY_TIME_RANGES = new Set(['day', 'week', 'month', 'year', 'd', 'w', 'm', 'y']);

function normalizeTavilyTopic(categories?: string): TavilySearchOptions['topic'] | undefined {
  if (!categories || !VALID_TAVILY_TOPICS.has(categories)) {
    return undefined;
  }

  return categories as TavilySearchOptions['topic'];
}

function normalizeTavilyTimeRange(timeRange?: string): TavilySearchOptions['timeRange'] | undefined {
  if (!timeRange || !VALID_TAVILY_TIME_RANGES.has(timeRange)) {
    return undefined;
  }

  return timeRange as TavilySearchOptions['timeRange'];
}

function resolveTimeoutSeconds(timeout?: number | string): number {
  const parsedTimeout = Number(timeout);

  if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
    return Math.ceil(DEFAULT_TIMEOUT_MS / 1000);
  }

  return Math.ceil(parsedTimeout / 1000);
}

async function searchViaMonid(
  apiKey: string,
  query: string,
  options: TavilySearchOptions,
  signal?: AbortSignal,
): Promise<Pick<TavilySearchResponse, 'results'>> {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS / 1000;
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new Error(`Request timed out after ${timeout} seconds.`)),
    timeout * 1000,
  );
  const requestSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };

  async function readRun(response: Response): Promise<MonidTavilyRun> {
    if (!response.ok) {
      throw new Error(`Monid ${response.status}: ${await response.text()}`);
    }
    return await response.json() as MonidTavilyRun;
  }

  try {
    const response = await fetch(`${MONID_API_URL}/v1/run`, {
      method: 'POST',
      headers,
      signal: requestSignal,
      body: JSON.stringify({
        provider: 'tavily',
        endpoint: '/search',
        input: {
          body: {
            query,
            max_results: options.maxResults,
            topic: options.topic,
            time_range: options.timeRange,
          },
        },
      }),
    });

    let run = await readRun(response);
    if (response.status === 202) {
      if (!run.runId) {
        throw new Error('Monid response is missing a run ID');
      }
      const runUrl = `${MONID_API_URL}/v1/runs/${encodeURIComponent(run.runId)}`;
      while (run.status !== 'COMPLETED' && !MONID_FAILURE_STATUSES.has(run.status ?? '')) {
        await delay(2000, undefined, { signal: requestSignal });
        run = await readRun(await fetch(runUrl, { headers, signal: requestSignal }));
      }
    }

    if (run.status && run.status !== 'COMPLETED') {
      throw new Error(`Monid run ${run.status}`);
    }

    const provider = run.providerResponse;
    if (provider && provider.httpStatus >= 400) {
      // Match the Tavily SDK's HTTP error message in the shared search error handler.
      const message = provider.error?.detail?.error;
      throw new Error(message ? String(message) : `${provider.httpStatus} Error: ${JSON.stringify(provider.error)}`);
    }
    if (!run.output) {
      throw new Error('Monid response is missing Tavily search results');
    }
    return run.output;
  } catch (error) {
    requestSignal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function tavilySearch(options: ISearchRequestOptions, signal?: AbortSignal): Promise<ISearchResponse> {
  const {
    query,
    limit = 10,
    categories,
    timeRange,
    apiKey,
  } = options;

  if (!query?.trim()) {
    throw new Error('Query cannot be empty');
  }

  const monidApiKey = process.env.MONID_API_KEY;
  if (!monidApiKey && !apiKey) {
    throw new Error('Tavily API key is required');
  }

  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Tavily search aborted');
  }

  const client = monidApiKey ? undefined : tavily({ apiKey });
  const searchOptions: TavilySearchOptions = {
    maxResults: limit,
    timeout: resolveTimeoutSeconds(options.timeout),
  };

  const topic = normalizeTavilyTopic(categories);
  if (topic) {
    searchOptions.topic = topic;
  }

  const normalizedTimeRange = normalizeTavilyTimeRange(timeRange);
  if (normalizedTimeRange) {
    searchOptions.timeRange = normalizedTimeRange;
  }

  try {
    const res = monidApiKey
      ? await searchViaMonid(monidApiKey, query, searchOptions, signal)
      : await client!.search(query, searchOptions);

    const results = res.results.map(item => ({
      title: item.title,
      url: item.url,
      snippet: item.content,
      engine: 'tavily',
    }));

    return {
      results,
      success: true,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Tavily search error.';
    searchLogger.error(msg);
    throw error;
  }
}
