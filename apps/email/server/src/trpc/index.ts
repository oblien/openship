/**
 * Top-level tRPC router. The exported `AppRouter` type is what the
 * client imports via `@zero/server/trpc` for type-safe RPC.
 */

import { router } from './trpc';
import { blockedSendersRouter } from './routes/blocked-senders';
import { mailRouter } from './routes/mail';
import { draftsRouter } from './routes/drafts';
import { labelsRouter } from './routes/labels';
import { notificationsRouter } from './routes/notifications';
import { settingsRouter } from './routes/settings';
import { shortcutRouter } from './routes/shortcut';
import { templatesRouter } from './routes/templates';
import { newslettersRouter } from './routes/newsletters';
import { userRouter } from './routes/user';
import { cookiePreferencesRouter } from './routes/cookies';
import { brandingRouter } from './routes/branding';
import { mailAgentsRouter, outboxRouter } from './routes/mail-agents';
import { assistantRouter, aiRouter } from './routes/assistant';
import {
  brainRouter,
  bimiRouter,
  connectionsRouter,
  meetRouter,
  notesRouter,
} from './routes/stubs';

export const appRouter = router({
  newsletters: newslettersRouter,
  assistant: assistantRouter,
  mailAgents: mailAgentsRouter,
  outbox: outboxRouter,
  mail: mailRouter,
  blockedSenders: blockedSendersRouter,
  drafts: draftsRouter,
  labels: labelsRouter,
  settings: settingsRouter,
  notifications: notificationsRouter,
  shortcut: shortcutRouter,
  templates: templatesRouter,
  user: userRouter,
  cookiePreferences: cookiePreferencesRouter,
  branding: brandingRouter,

  // Stubs - see `routes/stubs.ts`.
  ai: aiRouter,
  brain: brainRouter,
  bimi: bimiRouter,
  connections: connectionsRouter,
  meet: meetRouter,
  notes: notesRouter,
});

export type AppRouter = typeof appRouter;
