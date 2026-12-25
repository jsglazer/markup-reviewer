/** Stand-in for the `obsidian` package, which ships types only. Aliased in vitest.config.mts. */
import { vi } from 'vitest';

export const requestUrl = vi.fn();
