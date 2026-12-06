import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { AuthEvent, AuthPrompt, AuthType, Provider } from '@earendil-works/pi-ai';
import { SettingsManager, type ModelRuntime } from '@earendil-works/pi-coding-agent';
import { piAgentDir, root } from './config.js';
import { configuredModels } from './models.js';

export type LoginOptions = {
  runtime?: ModelRuntime;
  provider?: string;
  auth?: string;
  input?: Readable;
  output?: Writable;
  getDeviceId?: () => string;
  authPath?: string;
};

function authTypes(provider: Provider): AuthType[] {
  const types: AuthType[] = [];
  if (provider.auth.oauth) types.push('oauth');
  if (provider.auth.apiKey?.login) types.push('api_key');
  return types;
}

function writeLine(output: Writable, line = '') {
  output.write(`${line}\n`);
}

function notify(output: Writable, event: AuthEvent) {
  if (event.type === 'auth_url') {
    writeLine(output, `\nOpen this URL in your browser:\n${event.url}`);
    if (event.instructions) writeLine(output, event.instructions);
    return;
  }
  if (event.type === 'device_code') {
    writeLine(output, `\nOpen this URL in your browser:\n${event.verificationUri}`);
    writeLine(output, `Enter code: ${event.userCode}`);
    return;
  }
  writeLine(output, event.message);
  if (event.type === 'info' && event.links?.length) {
    for (const link of event.links) writeLine(output, link.label ? `${link.label}: ${link.url}` : link.url);
  }
}

async function select<T>(
  ask: (question: string, signal?: AbortSignal) => Promise<string>,
  output: Writable,
  message: string,
  options: readonly { label: string; description?: string; value: T }[],
  signal?: AbortSignal,
): Promise<T> {
  writeLine(output, `\n${message}`);
  options.forEach((option, index) => {
    const suffix = option.description ? ` — ${option.description}` : '';
    writeLine(output, `  ${index + 1}. ${option.label}${suffix}`);
  });
  const answer = (await ask(`Enter number (1-${options.length}): `, signal)).trim();
  const choice = /^\d+$/.test(answer) ? Number.parseInt(answer, 10) - 1 : -1;
  if (choice < 0 || choice >= options.length) throw Error(`Invalid selection: ${answer}`);
  return options[choice].value;
}

function parseAuthType(value: string): AuthType {
  if (value === 'oauth' || value === 'api_key') return value;
  throw Error(`Unknown auth method: ${value}`);
}

export async function loginProvider(options: LoginOptions = {}) {
  const runtime = options.runtime ?? await configuredModels({ refreshOnCreate: false });
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const authPath = options.authPath ?? join(piAgentDir, 'auth.json');
  const getDeviceId = options.getDeviceId ?? (() => SettingsManager.create(root, piAgentDir).getOrCreateDeviceId());
  const providers = runtime.getProviders()
    .filter(provider => authTypes(provider).length > 0)
    .sort((a, b) => a.id.localeCompare(b.id));
  if (!providers.length) throw Error('No login providers available');
  const controller = new AbortController();
  const rl = createInterface({ input, output });
  const pending: string[] = [];
  let closed = false;
  let waiter: { resolve: (line: string) => void; reject: (error: Error) => void; cleanup: () => void } | undefined;
  rl.on('SIGINT', () => controller.abort(Error('Login cancelled')));
  rl.on('line', line => {
    if (waiter) {
      const current = waiter;
      waiter = undefined;
      current.cleanup();
      current.resolve(line);
    } else {
      pending.push(line);
    }
  });
  rl.on('close', () => {
    closed = true;
    if (waiter) {
      const current = waiter;
      waiter = undefined;
      current.cleanup();
      current.reject(Error('Input closed'));
    }
  });
  const ask = (question: string, signal?: AbortSignal) => {
    const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    if (combined.aborted) return Promise.reject(combined.reason instanceof Error ? combined.reason : Error('Login cancelled'));
    output.write(question);
    if (pending.length) return Promise.resolve(pending.shift()!);
    if (closed) return Promise.reject(Error('Input closed'));
    return new Promise<string>((resolve, reject) => {
      const onAbort = () => {
        waiter = undefined;
        reject(combined.reason instanceof Error ? combined.reason : Error('Login cancelled'));
      };
      combined.addEventListener('abort', onAbort, { once: true });
      waiter = { resolve, reject, cleanup: () => combined.removeEventListener('abort', onAbort) };
    });
  };
  try {
    const requestedProvider = options.provider?.trim();
    const provider = requestedProvider
      ? providers.find(entry => entry.id === requestedProvider)
      : await select(
          ask,
          output,
          'Select provider:',
          providers.map(entry => ({ label: `${entry.name} (${entry.id})`, value: entry })),
        );
    if (!provider) throw Error(`Unknown provider: ${requestedProvider}`);
    const available = authTypes(provider);
    const requestedAuth = options.auth?.trim();
    const authType: AuthType = requestedAuth
      ? parseAuthType(requestedAuth)
      : available.length === 1
        ? available[0]
        : await select(
            ask,
            output,
            `Select authentication method for ${provider.name}:`,
            available.map(type => ({
              label: type === 'oauth' ? (provider.auth.oauth?.name ?? 'OAuth') : (provider.auth.apiKey?.name ?? 'API key'),
              value: type,
            })),
          );
    if (!available.includes(authType)) throw Error(`${provider.name} does not support ${authType} login`);
    await runtime.login(
      provider.id,
      authType,
      {
        signal: controller.signal,
        notify: event => notify(output, event),
        prompt: async (prompt: AuthPrompt) => {
          if (prompt.type === 'select') {
            return select(
              ask,
              output,
              prompt.message,
              prompt.options.map(option => ({ label: option.label, description: option.description, value: option.id })),
              prompt.signal,
            );
          }
          const suffix = prompt.placeholder ? ` (${prompt.placeholder})` : '';
          return ask(`${prompt.message}${suffix}: `, prompt.signal);
        },
      },
      { getDeviceId },
    );
    writeLine(output, `\nCredentials saved for ${provider.id} (${authType}) in ${authPath}`);
  } finally {
    rl.close();
  }
}
