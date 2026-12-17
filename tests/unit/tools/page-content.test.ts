import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  extractPageTextTool,
  searchPageTextTool,
  getPageMetadataTool,
  summarizeTextTool,
  translateTextTool,
  handleExtractPageText,
  handleSearchPageText,
  handleGetPageMetadata,
  handleSummarizeText,
  handleTranslateText,
  MODEL_TIMEOUT_MS,
} from '../../../src/tools/page-content.js';
import { MODULES, PRESETS } from '../../../src/tools/index.js';

const mockGetFirefox = vi.hoisted(() => vi.fn());

vi.mock('../../../src/index.js', () => ({
  getFirefox: () => mockGetFirefox(),
}));

function fakeFirefox(answer: (method: string, params: Record<string, unknown>) => unknown) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  return {
    calls,
    firefox: {
      getCurrentContextId: () => 'ctx-1',
      // defineToolHandler wraps every handler in a dialog guard since v0.11.x:
      // it checks for an open dialog and otherwise races the handler. A stub
      // without these makes the handler throw before reaching the BiDi call.
      getCurrentDialog: () => null,
      raceAgainstDialogOpened: (fn: () => unknown) => fn(),
      sendBiDiCommand: vi.fn(
        async (
          method: string,
          params: Record<string, unknown>,
          _options?: { timeout?: number }
        ) => {
          calls.push({ method, params });
          return answer(method, params);
        }
      ),
    },
  };
}

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? '').join('\n');

describe('page-content module', () => {
  it('is registered, and only in the "all" preset', () => {
    expect(MODULES.map((m) => m.name)).toContain('page-content');
    for (const [name, modules] of Object.entries(PRESETS)) {
      if (name === 'all') {
        expect(modules).toContain('page-content');
      } else {
        expect(modules).not.toContain('page-content');
      }
    }
  });

  it('declares the page content tools as read-only', () => {
    for (const tool of [
      extractPageTextTool,
      searchPageTextTool,
      getPageMetadataTool,
      summarizeTextTool,
      translateTextTool,
    ]) {
      expect(tool.annotations.readOnlyHint).toBe(true);
      expect(tool.description.length).toBeGreaterThan(0);
    }
    expect(extractPageTextTool.name).toBe('extract_page_text');
    expect(searchPageTextTool.name).toBe('search_page_text');
    expect(getPageMetadataTool.name).toBe('get_page_metadata');
    expect(summarizeTextTool.name).toBe('summarize_text');
    expect(translateTextTool.name).toBe('translate_text');
  });
});

describe('search_page_text', () => {
  beforeEach(() => mockGetFirefox.mockReset());

  it('searches the selected context and passes through the reported ranking and bounds', async () => {
    const result = {
      passages: [{ text: 'Startup warnings', offset: 204 }],
      ranking: 'keyword',
      truncated: true,
      fallback: 'semantic-unavailable',
    };
    const { firefox } = fakeFirefox(() => result);
    mockGetFirefox.mockResolvedValue(firefox);
    const response = await handleSearchPageText({
      query: '  startup  ',
      ranking: 'hybrid',
      limit: 1,
      removeBoilerplate: true,
    });
    expect(firefox.sendBiDiCommand).toHaveBeenCalledOnce();
    expect(firefox.sendBiDiCommand).toHaveBeenCalledWith(
      'moz:pageExtractor.searchText',
      { context: 'ctx-1', query: 'startup', ranking: 'hybrid', limit: 1, removeBoilerplate: true },
      { timeout: MODEL_TIMEOUT_MS }
    );
    expect(JSON.parse(text(response))).toEqual(result);
  });

  it('rejects a blank query without issuing a BiDi command', async () => {
    // The handler cannot avoid getFirefox(): defineToolHandler's dialog guard
    // calls it before the handler body runs. What must hold is that validation
    // fails before any command reaches the browser.
    const { firefox } = fakeFirefox(() => ({}));
    mockGetFirefox.mockResolvedValue(firefox);
    const response = await handleSearchPageText({ query: '  ' });
    expect(response.isError).toBe(true);
    expect(firefox.sendBiDiCommand).not.toHaveBeenCalled();
  });
});

describe('extract_page_text', () => {
  beforeEach(() => mockGetFirefox.mockReset());

  it('calls moz:pageExtractor.getText on the current context, with only the given options', async () => {
    const { firefox, calls } = fakeFirefox(() => ({
      text: 'Hello world',
      links: ['https://a.example/'],
    }));
    mockGetFirefox.mockResolvedValue(firefox);
    const r = await handleExtractPageText({ removeBoilerplate: true });
    expect(calls).toEqual([
      {
        method: 'moz:pageExtractor.getText',
        params: { context: 'ctx-1', options: { removeBoilerplate: true } },
      },
    ]);
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('Hello world');
    // Page extraction is local and fast: the default timeout.
    expect(firefox.sendBiDiCommand.mock.calls[0][2]).toBeUndefined();
    expect(text(r)).toContain('https://a.example/');
  });

  it('caps the inline text at maxLength and says so', async () => {
    const { firefox } = fakeFirefox(() => ({ text: 'x'.repeat(50), links: [] }));
    mockGetFirefox.mockResolvedValue(firefox);
    const r = await handleExtractPageText({ maxLength: 10 });
    expect(text(r)).toContain('x'.repeat(10));
    expect(text(r)).not.toContain('x'.repeat(11));
    expect(text(r)).toMatch(/truncated.*50/u);
  });

  it('opts into waiting and reports the URL that supplied the text', async () => {
    const url = 'https://example.com/login';
    const { firefox, calls } = fakeFirefox(() => ({
      text: 'Sign in',
      links: [],
      timedOut: false,
      url,
    }));
    mockGetFirefox.mockResolvedValue(firefox);
    const response = await handleExtractPageText({ waitForText: true });
    expect(calls).toEqual([
      {
        method: 'moz:pageExtractor.getText',
        params: { context: 'ctx-1', options: {}, waitForText: true },
      },
    ]);
    expect(text(response)).toBe(`Page URL: ${url}\nSign in`);
  });

  it('reports an expired wait without presenting an empty page as a result', async () => {
    const { firefox } = fakeFirefox(() => ({ text: '', links: [], timedOut: true, url: null }));
    mockGetFirefox.mockResolvedValue(firefox);
    const response = await handleExtractPageText({ waitForText: true });
    expect(text(response)).toBe('Timed out waiting for readable page text.');
  });

  it('reports older fx4a builds that ignore waitForText', async () => {
    const { firefox } = fakeFirefox(() => ({ text: '', links: [] }));
    mockGetFirefox.mockResolvedValue(firefox);
    const response = await handleExtractPageText({ waitForText: true });
    expect(response.isError).toBe(true);
    expect(text(response)).toContain('does not support waitForText');
  });

  it('reports an unsupported build as a tool error, not a crash', async () => {
    const { firefox } = fakeFirefox(() => {
      throw new Error('unknown command: moz:pageExtractor.getText');
    });
    mockGetFirefox.mockResolvedValue(firefox);
    const r = await handleExtractPageText({});
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('unknown command');
  });

  it('refuses when there is no browsing context', async () => {
    const { firefox } = fakeFirefox(() => ({}));
    firefox.getCurrentContextId = () => null as unknown as string;
    mockGetFirefox.mockResolvedValue(firefox);
    const r = await handleExtractPageText({});
    expect(r.isError).toBe(true);
    expect(firefox.sendBiDiCommand).not.toHaveBeenCalled();
  });
});

describe('get_page_metadata', () => {
  beforeEach(() => mockGetFirefox.mockReset());

  it('calls moz:pageExtractor.getPageMetadata on the current context', async () => {
    const { firefox, calls } = fakeFirefox(() => ({
      wordCount: 64,
      language: 'en',
      isReaderable: true,
    }));
    mockGetFirefox.mockResolvedValue(firefox);
    const r = await handleGetPageMetadata({});
    expect(calls).toEqual([
      { method: 'moz:pageExtractor.getPageMetadata', params: { context: 'ctx-1' } },
    ]);
    expect(text(r)).toContain('"wordCount": 64');
  });
});

describe('summarize_text', () => {
  beforeEach(() => mockGetFirefox.mockReset());

  it('calls moz:summarization.summarize with the text', async () => {
    const { firefox, calls } = fakeFirefox(() => ({ summary: 'Short.' }));
    mockGetFirefox.mockResolvedValue(firefox);
    const r = await handleSummarizeText({ text: 'A long text.' });
    expect(calls).toEqual([
      { method: 'moz:summarization.summarize', params: { text: 'A long text.' } },
    ]);
    expect(text(r)).toContain('Short.');
    // The first call loads a model: it gets the long timeout, longer than the 10 s default.
    expect(MODEL_TIMEOUT_MS).toBeGreaterThan(10000);
    expect(firefox.sendBiDiCommand.mock.calls[0][2]).toEqual({ timeout: MODEL_TIMEOUT_MS });
  });

  it('refuses a missing text without calling Firefox', async () => {
    const { firefox } = fakeFirefox(() => ({}));
    mockGetFirefox.mockResolvedValue(firefox);
    const r = await handleSummarizeText({} as { text: string });
    expect(r.isError).toBe(true);
    expect(firefox.sendBiDiCommand).not.toHaveBeenCalled();
  });
});

describe('translate_text', () => {
  beforeEach(() => mockGetFirefox.mockReset());

  it('calls moz:translation.translate with the languages and isHTML', async () => {
    const { firefox, calls } = fakeFirefox(() => ({ translatedText: 'Hallo' }));
    mockGetFirefox.mockResolvedValue(firefox);
    const r = await handleTranslateText({
      text: 'Hello',
      sourceLanguage: 'en',
      targetLanguage: 'de',
    });
    expect(calls).toEqual([
      {
        method: 'moz:translation.translate',
        params: { text: 'Hello', sourceLanguage: 'en', targetLanguage: 'de', isHTML: false },
      },
    ]);
    expect(text(r)).toContain('Hallo');
    expect(firefox.sendBiDiCommand.mock.calls[0][2]).toEqual({ timeout: MODEL_TIMEOUT_MS });
  });

  it('refuses missing languages without calling Firefox', async () => {
    const { firefox } = fakeFirefox(() => ({}));
    mockGetFirefox.mockResolvedValue(firefox);
    const r = await handleTranslateText({ text: 'Hello' } as never);
    expect(r.isError).toBe(true);
    expect(firefox.sendBiDiCommand).not.toHaveBeenCalled();
  });
});
