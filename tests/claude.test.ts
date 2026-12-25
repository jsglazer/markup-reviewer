import { requestUrl } from 'obsidian';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	draftCommitMessage,
	readMarkup,
	type CommitOptions,
	type ReadOptions,
} from '../src/claude';

const request = vi.mocked(requestUrl as unknown as (p: { body: string }) => Promise<unknown>);

const read: ReadOptions = {
	apiKey: 'k',
	model: 'claude-sonnet-5-5',
	effort: 'low',
	pdfBase64: 'JVBERi0=',
	noteName: 'Note',
	markdown: 'Some text.',
};

const commit: CommitOptions = {
	apiKey: 'k',
	model: 'claude-sonnet-5-5',
	noteName: 'Note',
	stats: '+1 word',
	changes: 'L1: {++new++}',
};

/** A whole streamed answer, as requestUrl returns it. */
function answer(text: string, stopReason: string, extra: Record<string, unknown> = {}) {
	const events: Array<Record<string, unknown>> = [
		{
			type: 'message_start',
			message: {
				id: 'm',
				type: 'message',
				role: 'assistant',
				model: 'claude-sonnet-5-5',
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		},
		{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
		{ type: 'content_block_stop', index: 0 },
		{
			type: 'message_delta',
			delta: { stop_reason: stopReason, stop_sequence: null, ...extra },
			usage: { output_tokens: 5 },
		},
		{ type: 'message_stop' },
	];
	const body = events
		.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`)
		.join('');
	return {
		status: 200,
		headers: { 'content-type': 'text/event-stream' },
		arrayBuffer: new TextEncoder().encode(body).buffer,
	};
}

/** A whole non-streamed answer. */
function reply(text: string, stopReason: string, extra: Record<string, unknown> = {}) {
	const body = JSON.stringify({
		id: 'm',
		type: 'message',
		role: 'assistant',
		model: 'claude-sonnet-5-5',
		content: [{ type: 'text', text }],
		stop_reason: stopReason,
		stop_sequence: null,
		usage: { input_tokens: 10, output_tokens: 5 },
		...extra,
	});
	return {
		status: 200,
		headers: { 'content-type': 'application/json' },
		arrayBuffer: new TextEncoder().encode(body).buffer,
	};
}

beforeEach(() => {
	request.mockReset();
});

describe('readMarkup', () => {
	it('names the category of a refusal', async () => {
		request.mockResolvedValueOnce(
			answer('', 'refusal', {
				stop_details: { type: 'refusal', category: 'bio', explanation: null },
			}),
		);
		await expect(readMarkup(read)).rejects.toThrow('(category: bio)');
	});

	it('says "unspecified" when a refusal has no category', async () => {
		request.mockResolvedValueOnce(answer('', 'refusal'));
		await expect(readMarkup(read)).rejects.toThrow('(category: unspecified)');
	});

	it('reports a cut-off answer', async () => {
		request.mockResolvedValueOnce(answer('{"a', 'max_tokens'));
		await expect(readMarkup(read)).rejects.toThrow('cut off');
	});
});

describe('draftCommitMessage', () => {
	it('returns the message', async () => {
		request.mockResolvedValueOnce(reply(' Add a word ', 'end_turn'));
		expect(await draftCommitMessage(commit)).toBe('Add a word');
	});

	it('names the category of a refusal', async () => {
		request.mockResolvedValueOnce(
			reply('', 'refusal', {
				stop_details: { type: 'refusal', category: 'bio', explanation: null },
			}),
		);
		await expect(draftCommitMessage(commit)).rejects.toThrow('(category: bio)');
	});
});
