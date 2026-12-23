// SPDX-License-Identifier: GPL-3.0-only
// Which address the page runs on, and what it may keep there.
//
// Browser storage belongs to an origin, not to a page. On *.github.io every
// Pages site of the same account shares one origin, so a script on any of them
// could read an AI key or an MCP code left in storage, or plant an endpoint or
// a code of its own (sessionStorage too, when it was opened in the same tab).
// There BoardLab keeps both in memory only. On an origin of its own (HOME_URL, or a
// localhost server) it may remember them.

export const HOME_URL = 'https://boardlab.vibedit.app/';

export function isSharedOrigin(hostname = globalThis.location?.hostname) {
  return /(^|\.)github\.io\.?$/i.test(String(hostname || ''));
}

/** The origin a local Ollama must allow for this page to reach it. */
export function pageOrigin(origin = globalThis.location?.origin) {
  return /^https?:\/\//.test(String(origin || '')) ? origin : new URL(HOME_URL).origin;
}
