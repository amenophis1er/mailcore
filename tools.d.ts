// Types for '@amenophis1er/mailcore/tools': MCP mail and calendar tools as
// plain objects. Schemas are built with the consumer's zod (a peer dependency, ^4).

import type { z } from 'zod';
import type { Mailcore } from './index.js';

/**
 * What a call can do, strictest first:
 * - 'others': sends mail to someone, or changes a meeting that has other attendees
 * - 'own-calendar': an appointment on my own calendar, nobody else involved
 * - 'draft': creates, edits or deletes a draft; nothing is sent. update_draft, add_attachment and
 *   delete_draft (and send_draft) act only on an item that is a draft: any other id is refused
 *   (an error with code NOT_A_DRAFT), nothing changed, deleted or sent
 * - 'local': changes state without mailing anyone (mark read, files written)
 * - 'read': reads only
 */
export type MailToolEffect = 'read' | 'local' | 'draft' | 'own-calendar' | 'others';
export const EFFECTS: MailToolEffect[];

export interface MailToolContext { signal?: AbortSignal }

export interface MailTool<Shape extends z.ZodRawShape = z.ZodRawShape> {
  /** The MCP tool name (served as mcp__mail__<name>). */
  name: string;
  description: string;
  input: z.ZodObject<Shape>;
  /** The worst case for any call. */
  effect: MailToolEffect;
  /** The effect of one call, for tools whose effect depends on it (create/update/delete_event). */
  effectFor?: (core: Mailcore, args: z.infer<z.ZodObject<Shape>>) => MailToolEffect | Promise<MailToolEffect>;
  /** Run against one mailcore instance; resolves to the data the MCP server sends as JSON text (JSON.stringify(result, null, 2)). */
  run(core: Mailcore, args: z.infer<z.ZodObject<Shape>>, ctx?: MailToolContext): Promise<string | object>;
}

export interface MailToolsOptions {
  /**
   * Allow send_draft and calendar calls that mail other people. Default false.
   * A boolean is fixed when the tools are built; false leaves send_draft out of the set.
   * A function is asked live (sync) at each point a tool would send or notify, after the
   * tool's last await; anything but `true`, or a throw, counts as not allowed. With a
   * function send_draft is always in the set and refuses while sending is off.
   */
  allowSend?: boolean | (() => boolean);
  /**
   * Directory of save_attachments; default <core.dataDir>/attachments. An agent's `dir` is a
   * sub-folder of it: absolute paths and `..` are refused, and so is any folder that, every
   * symbolic link resolved, is not this directory (resolved too) or inside it.
   */
  attachmentsDir?: string | null;
  /** How save_attachments' description names that directory; default the path. */
  attachmentsLabel?: string;
  /** End of the refusal message when sending is off. */
  sendDisabledHint?: string;
  /**
   * Where add_attachment gets a file's bytes. When given, the tool never opens the path itself
   * (a product checks and reads in one step, so the file cannot be swapped in between); a throw
   * is the tool's error, with its message. The attachment is still named after the path.
   */
  readAttachment?: (path: string) => Buffer | Uint8Array | Promise<Buffer | Uint8Array>;
}

/** Static: no mailcore instance needed to list them (a manifest can declare them). */
export function mailTools(opts?: MailToolsOptions): MailTool[];

/** The server instructions that go with the tools ("<name>: the user's mailboxes …"). */
export function mailInstructions(opts?: { allowSend?: boolean; name?: string }): string;
/** The server's instructions with sending off; mailInstructions({ allowSend: true }) for the other variant. */
export const MAIL_INSTRUCTIONS: string;
