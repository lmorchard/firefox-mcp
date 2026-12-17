/**
 * Page content tools: extract, search, summarize and translate with Firefox's own
 * `moz:` WebDriver BiDi modules (moz:pageExtractor, moz:summarization,
 * moz:translation). These modules are not in stock Firefox; a build without
 * them answers "unknown command", which these tools return as a tool error.
 *
 * Opt-in: the module is in no preset except "all". Enable it with
 * `--tools ...,page-content`.
 */

import { jsonResponse, successResponse } from '../utils/response-helpers.js';
import { defineModule, defineToolHandler, type ToolDefinition } from './module.js';
import type { McpToolResponse } from '../types/common.js';

const DEFAULT_MAX_LENGTH = 20000;
const MAX_LINKS = 50;
/** Model-backed tools can load a model on first use; the BiDi default is 10 s. */
export const MODEL_TIMEOUT_MS = 120000;

function requireContext(contextId: string | null): string {
  if (!contextId) {
    throw new Error('No active browsing context');
  }
  return contextId;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

// ============================================================================
// Tool: extract_page_text
// ============================================================================

export const extractPageTextTool = {
  name: 'extract_page_text',
  description:
    "Extract the selected page's readable text and links with Firefox's page extractor " +
    '(moz:pageExtractor.getText). removeBoilerplate drops navigation, headers and footers; ' +
    'justViewport limits it to what is on screen. Text is capped at maxLength (default 20000 chars).',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      removeBoilerplate: {
        type: 'boolean',
        description: 'Drop navigation, headers, footers and similar boilerplate.',
      },
      justViewport: {
        type: 'boolean',
        description: 'Only text currently visible in the viewport.',
      },
      sufficientLength: {
        type: 'integer',
        description: 'Stop extracting once this many characters are collected.',
      },
      maxLength: {
        type: 'number',
        description: 'Max characters to return inline (default: 20000).',
      },
      waitForText: {
        type: 'boolean',
        description: 'Retry an empty read briefly after navigation or while the page renders.',
      },
    },
  },
} as const satisfies ToolDefinition;

export const handleExtractPageText = defineToolHandler<typeof extractPageTextTool>(
  async (input): Promise<McpToolResponse> => {
    const args = (input ?? {}) as {
      removeBoilerplate?: boolean;
      justViewport?: boolean;
      sufficientLength?: number;
      maxLength?: number;
      waitForText?: boolean;
    };
    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();
    const context = requireContext(firefox.getCurrentContextId());
    const options: Record<string, unknown> = {};
    for (const key of ['removeBoilerplate', 'justViewport', 'sufficientLength'] as const) {
      if (args[key] !== undefined) {
        options[key] = args[key];
      }
    }
    const result = await firefox.sendBiDiCommand('moz:pageExtractor.getText', {
      context,
      options,
      ...(args.waitForText ? { waitForText: true } : {}),
    });
    if (args.waitForText && typeof result?.timedOut !== 'boolean') {
      throw new Error('This Firefox build does not support waitForText.');
    }
    const full = typeof result?.text === 'string' ? result.text : '';
    const maxLength = args.maxLength ?? DEFAULT_MAX_LENGTH;
    const shown = full.length > maxLength ? full.slice(0, maxLength) : full;
    const parts = [shown];
    if (args.waitForText) {
      if (result.timedOut) {
        parts[0] = 'Timed out waiting for readable page text.';
      } else {
        parts.unshift(`Page URL: ${result.url}`);
      }
    }
    if (shown.length < full.length) {
      parts.push(`\n[truncated: showing ${shown.length} of ${full.length} chars]`);
    }
    const links: unknown[] = Array.isArray(result?.links) ? result.links : [];
    if (links.length > 0) {
      parts.push(`\nLinks (${links.length}):`);
      for (const link of links.slice(0, MAX_LINKS)) {
        parts.push(`- ${String(link)}`);
      }
      if (links.length > MAX_LINKS) {
        parts.push(`- … ${links.length - MAX_LINKS} more`);
      }
    }
    return successResponse(parts.join('\n'));
  }
);

export const searchPageTextTool = {
  name: 'search_page_text',
  description:
    'Find relevant passages in the selected page without taking a snapshot or reading the whole page. ' +
    'Use keyword for exact terms, or hybrid for related wording. Hybrid needs Firefox ML and may download a model. ' +
    'Returns verbatim passages and their offsets, plus any truncation or ranking fallback.',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What to look for (up to 512 UTF-16 code units).' },
      limit: {
        type: 'integer',
        description: 'Maximum passages, from 1 to 10 (default 5).',
      },
      ranking: {
        type: 'string',
        enum: ['keyword', 'hybrid'],
        description: 'Ranking mode (default keyword).',
      },
      removeBoilerplate: {
        type: 'boolean',
        description: 'Prefer main article content when available (default false).',
      },
    },
    required: ['query'],
  },
} as const satisfies ToolDefinition;

export const handleSearchPageText = defineToolHandler<typeof searchPageTextTool>(async (input) => {
  const args = (input ?? {}) as {
    query?: unknown;
    limit?: number;
    ranking?: 'keyword' | 'hybrid';
    removeBoilerplate?: boolean;
  };
  const query = requireString(args.query, 'query').trim();
  if (!query || query.length > 512) {
    throw new Error('query must contain 1 to 512 UTF-16 code units');
  }
  const { getFirefox } = await import('../index.js');
  const firefox = await getFirefox();
  const context = requireContext(firefox.getCurrentContextId());
  const { limit, ranking, removeBoilerplate } = args;
  const result = await firefox.sendBiDiCommand(
    'moz:pageExtractor.searchText',
    { context, query, limit, ranking, removeBoilerplate },
    ranking === 'hybrid' ? { timeout: MODEL_TIMEOUT_MS } : undefined
  );
  return jsonResponse(result);
});

// ============================================================================
// Tool: get_page_metadata
// ============================================================================

export const getPageMetadataTool = {
  name: 'get_page_metadata',
  description:
    "Get the selected page's metadata from Firefox's page extractor " +
    '(moz:pageExtractor.getPageMetadata): word count, language, readability and structured-data types.',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {},
  },
} as const satisfies ToolDefinition;

export const handleGetPageMetadata = defineToolHandler<typeof getPageMetadataTool>(
  async (_args): Promise<McpToolResponse> => {
    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();
    const context = requireContext(firefox.getCurrentContextId());
    const result = await firefox.sendBiDiCommand('moz:pageExtractor.getPageMetadata', { context });
    return jsonResponse(result ?? {});
  }
);

// ============================================================================
// Tool: summarize_text
// ============================================================================

export const summarizeTextTool = {
  name: 'summarize_text',
  description:
    "Summarize text with Firefox's on-device summarization model (moz:summarization.summarize). " +
    'The first call can take several seconds while the model loads.',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'The text to summarize.' },
    },
    required: ['text'],
  },
} as const satisfies ToolDefinition;

export const handleSummarizeText = defineToolHandler<typeof summarizeTextTool>(
  async (input): Promise<McpToolResponse> => {
    const args = (input ?? {}) as { text?: unknown };
    const text = requireString(args.text, 'text');
    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();
    const result = await firefox.sendBiDiCommand(
      'moz:summarization.summarize',
      { text },
      { timeout: MODEL_TIMEOUT_MS }
    );
    return successResponse(typeof result?.summary === 'string' ? result.summary : '');
  }
);

// ============================================================================
// Tool: translate_text
// ============================================================================

export const translateTextTool = {
  name: 'translate_text',
  description:
    "Translate text with Firefox's on-device translation (moz:translation.translate). " +
    'Languages are BCP 47 codes such as "en", "de", "fr".',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'The text to translate.' },
      sourceLanguage: { type: 'string', description: 'Language of the text, e.g. "de".' },
      targetLanguage: { type: 'string', description: 'Language to translate into, e.g. "en".' },
      isHTML: { type: 'boolean', description: 'Treat text as HTML (default false).' },
    },
    required: ['text', 'sourceLanguage', 'targetLanguage'],
  },
} as const satisfies ToolDefinition;

export const handleTranslateText = defineToolHandler<typeof translateTextTool>(
  async (input): Promise<McpToolResponse> => {
    const args = (input ?? {}) as {
      text?: unknown;
      sourceLanguage?: unknown;
      targetLanguage?: unknown;
      isHTML?: unknown;
    };
    const text = requireString(args.text, 'text');
    const sourceLanguage = requireString(args.sourceLanguage, 'sourceLanguage');
    const targetLanguage = requireString(args.targetLanguage, 'targetLanguage');
    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();
    const result = await firefox.sendBiDiCommand(
      'moz:translation.translate',
      {
        text,
        sourceLanguage,
        targetLanguage,
        isHTML: args.isHTML === true,
      },
      { timeout: MODEL_TIMEOUT_MS }
    );
    return successResponse(typeof result?.translatedText === 'string' ? result.translatedText : '');
  }
);

export const module = defineModule({
  name: 'page-content',
  description:
    "Extract, search, summarize and translate page content with Firefox's moz: BiDi modules.",
  tools: [
    [extractPageTextTool, handleExtractPageText],
    [searchPageTextTool, handleSearchPageText],
    [getPageMetadataTool, handleGetPageMetadata],
    [summarizeTextTool, handleSummarizeText],
    [translateTextTool, handleTranslateText],
  ],
});
