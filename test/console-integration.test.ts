import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import ts from "typescript";
import { initialAccountFilter, updateAccountFilter } from "../client/console/statsFilters";
import { stripSystemMessageNoise } from "../client/console/subagentNoise";
import { TelemetryStore } from "../client/store";
import {
  UNIFIED_SCREEN_ID,
  UNIFIED_SETTINGS_ID,
  openUnifiedConsole,
  resolveInitialTab,
} from "../client/unified-navigation";
import contributeServer from "../index.server";
import contributeAutoCompactServer from "../plugins/agy-auto-compact/index.server";
import contributeSessionStatsServer from "../plugins/session-stats/index.server";
import { buildSparklines } from "../shared/analytics-math";
import {
  DEFAULT_THRESHOLD_TOKENS,
  buildCompactCommand,
  canonicalModelRuleKey,
  formatTokensCompact,
  parseThresholdInput,
  resolveThresholdForModel,
} from "../shared/auto-compact";
import { inferContextWindowTokens } from "../server/adapters/builder";
import { exportDashboardMarkdown, getDashboardSummary } from "../server/dashboard";
import { windowForModel } from "../server/console/agyRecords";
import { resolveActiveRate } from "../shared/pricing";
import {
  AGENT_ID_METADATA_KEY,
  OMP_ULTRA_BUCKET_ID,
  OMP_ULTRA_GROUP_NAME,
  PENDING_ACCOUNT_METADATA_KEY,
  groupForPool,
  isAntigravityProvider,
  pendingAccountIdFromMetadata,
  subagentDetailSchema,
  subagentSummarySchema,
  ultraMonthlyGroup,
  type QuotaGroup,
} from "../shared/console/contracts";
import { UsageStatsReader } from "../server/console/stats";
import {
  AgentIdStamper,
  PendingSwitches,
  cancelPendingSwitch,
  registerHooks,
  switchAgentAccount,
} from "../server/console/hooks";
import {
  getInstalledHookScriptPath,
  installAutoCompactHook,
  materializeHookScriptToDataDir,
} from "../server/auto-compact/status";
import {
  isUltraPlan,
  mergeUltraAllowanceQuota,
  parseOmpUltraAllowances,
} from "../server/console/ompUltraQuota";
import { detectExternalConsole } from "../server/console/externalConsole";
import { dataDir as consoleDataDir } from "../server/console/paths";
import { AccountStore } from "../server/console/store";
import { listAllCliAppDataDirs, locateConversationDb } from "../server/paths";
import { PluginLeaseController } from "../server/plugin-lease";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("antigravity-console integration", () => {
  it("preserves antigravity-accounts plugin-data directory for zero-relogin migration", () => {
    const prev = process.env.PASEO_HOME;
    const fakeHome = makeTempDir("paseo-home-");
    process.env.PASEO_HOME = fakeHome;
    try {
      assert.equal(consoleDataDir(), join(fakeHome, "plugin-data", "antigravity-accounts"));
    } finally {
      if (prev === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prev;
    }
  });

  it("telemetry paths discover conversation DBs inside antigravity-accounts profiles", () => {
    const prevPaseo = process.env.PASEO_HOME;
    const prevCli = process.env.ANTIGRAVITY_CLI_DATA_DIR;
    const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
    const root = makeTempDir("agy-profiles-");
    const fakePaseo = join(root, "paseo");
    const fakeCli = join(root, "default-cli");
    const fakeApp = join(root, "default-app");
    const profileCli = join(
      fakePaseo,
      "plugin-data",
      "antigravity-accounts",
      "profiles",
      "a12345678",
      "home",
      ".gemini",
      "antigravity-cli",
    );
    mkdirSync(join(profileCli, "conversations"), { recursive: true });
    const convId = "ec49188a-cfe0-4ed3-92b5-00cc2d1df88a";
    const dbPath = join(profileCli, "conversations", `${convId}.db`);
    writeFileSync(dbPath, "");

    process.env.PASEO_HOME = fakePaseo;
    process.env.ANTIGRAVITY_CLI_DATA_DIR = fakeCli;
    process.env.ANTIGRAVITY_APP_DATA_DIR = fakeApp;
    try {
      const dirs = listAllCliAppDataDirs();
      assert.ok(dirs.includes(profileCli));
      const found = locateConversationDb(convId);
      assert.ok(found);
      assert.equal(found.dbPath, dbPath);
      assert.equal(found.appDataDir, profileCli);
      assert.equal(found.source, "cli");
    } finally {
      if (prevPaseo === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseo;
      if (prevCli === undefined) delete process.env.ANTIGRAVITY_CLI_DATA_DIR;
      else process.env.ANTIGRAVITY_CLI_DATA_DIR = prevCli;
      if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    }
  });

  it("AccountStore loads and updates persisted accounts.json cleanly", async () => {
    const root = makeTempDir("agy-store-");
    const file = join(root, "accounts.json");
    const store = new AccountStore(() => file);
    const initial = await store.load();
    assert.equal(initial.defaultAccountId, "default");
    assert.deepEqual(initial.accounts, []);

    const createdId = store.newAccountId();
    await store.update((draft) => {
      draft.accounts.push({
        id: createdId,
        label: "Work",
        createdAt: new Date().toISOString(),
        email: "work@example.com",
        credentialFiles: [],
        unsafeDetail: null,
        fallbackEnabled: true,
        note: "primary",
      });
      draft.defaultAccountId = createdId;
    });

    const reloaded = new AccountStore(() => file);
    const loaded = await reloaded.load();
    assert.equal(loaded.defaultAccountId, createdId);
    assert.equal(loaded.accounts.length, 1);
    assert.equal(loaded.accounts[0]?.label, "Work");
  });

  it("stripSystemMessageNoise removes SessionStart hook blocks and preserves user prompt", () => {
    const raw =
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nHook rules\n</SYSTEM_MESSAGE>\n\nInspect the server module.\n<SYSTEM_MESSAGE>\nExtra\n</SYSTEM_MESSAGE>";
    assert.equal(stripSystemMessageNoise(raw), "Inspect the server module.");
    assert.equal(stripSystemMessageNoise("<SYSTEM_MESSAGE>only system</SYSTEM_MESSAGE>"), "");
    assert.equal(stripSystemMessageNoise("Plain task text"), "Plain task text");
  });

  it("server entrypoint registers telemetry + console handlers without RPC collisions", async () => {
    const prevPaseo = process.env.PASEO_HOME;
    process.env.PASEO_HOME = makeTempDir("agy-server-wire-");
    try {
      const rpcNames = new Set<string>();
      const duplicateRpcs: string[] = [];
      const hookNames: string[] = [];
      let usageSources = 0;
      let settingsRegistered = 0;

      const fakeServer = {
        registerSettings() {
          settingsRegistered += 1;
          return {
            read: async () => ({ status: "ready", values: { includeDesktopApp: true, pricingMode: "promo" } }),
            subscribe: () => () => {},
          };
        },
        handle(contract: { name: string }) {
          if (rpcNames.has(contract.name)) duplicateRpcs.push(contract.name);
          rpcNames.add(contract.name);
          return () => {};
        },
        addHook(name: string) {
          hookNames.push(name);
          return () => {};
        },
        registerUsageSource() {
          usageSources += 1;
          return () => {};
        },
      };

      const stop = contributeServer(fakeServer as never);
      assert.deepEqual(duplicateRpcs, []);
      assert.equal(settingsRegistered, 1);
      assert.equal(usageSources, 1);
      assert.equal(existsSync(resolve("assets/antigravity-mark.svg")), true);
      assert.ok(rpcNames.has("agy-telemetry.session-batch"));
      assert.ok(rpcNames.has("agy-telemetry.dashboard-summary"));
      assert.ok(rpcNames.has("accounts.list"));
      assert.ok(rpcNames.has("subagents.list"));
      assert.ok(rpcNames.has("artifacts.list"));
      assert.ok(rpcNames.has("orchestrator.get"));
      assert.ok(rpcNames.has("auto-compact.get"));
      assert.ok(rpcNames.has("auto-compact.save"));
      assert.ok(rpcNames.has("auto-compact.install-hook"));
      assert.ok(hookNames.includes("agent.create.before"));
      assert.ok(hookNames.includes("agent.open.before"));
      assert.ok(hookNames.includes("agent.turn.before"));
      assert.ok(hookNames.includes("agent.turn.after"));
      await stop();
    } finally {
      if (prevPaseo === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseo;
    }
  });

  it("client entrypoints register distinct contribution IDs with no collisions", () => {
    const files = [resolve("index.client.tsx"), resolve("client/console/register.tsx")];
    const methods = new Set([
      "addScreen",
      "addSettingsScreen",
      "addSidebarHeaderItem",
      "addSidebarFooterItem",
      "addWorkspaceRowBadgeItem",
      "addCommandCenterItem",
      "addSlashCommand",
      "addComposerItem",
      "addAgentPanel",
      "addTimelineTransformer",
    ]);
    const seen = new Map<string, Set<string>>();
    const duplicates: string[] = [];

    for (const file of files) {
      const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      function visit(node: ts.Node) {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          methods.has(node.expression.name.text) &&
          node.arguments.length > 0 &&
          ts.isObjectLiteralExpression(node.arguments[0])
        ) {
          const method = node.expression.name.text;
          const keyName = method === "addSlashCommand" ? "name" : "id";
          for (const prop of node.arguments[0].properties) {
            if (ts.isPropertyAssignment(prop) && prop.name.getText(sf) === keyName) {
              const id = prop.initializer.getText(sf).replace(/^['"]|['"]$/g, "");
              let set = seen.get(method);
              if (!set) {
                set = new Set();
                seen.set(method, set);
              }
              if (set.has(id)) duplicates.push(`${method}:${id}`);
              set.add(id);
            }
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(sf);
    }

    assert.deepEqual(duplicates, []);
    assert.deepEqual([...(seen.get("addScreen") ?? [])].sort(), ["UNIFIED_SCREEN_ID"]);
    assert.deepEqual([...(seen.get("addSettingsScreen") ?? [])].sort(), ["UNIFIED_SETTINGS_ID"]);
    assert.deepEqual([...(seen.get("addSidebarHeaderItem") ?? [])].sort(), ["agy-telemetry-nav"]);
    assert.deepEqual([...(seen.get("addSidebarFooterItem") ?? [])].sort(), ["accounts"]);
    assert.deepEqual([...(seen.get("addSlashCommand") ?? [])].sort(), ["telemetry"]);
    assert.deepEqual([...(seen.get("addComposerItem") ?? [])].sort(), ["account", "context-speed"]);
    assert.deepEqual([...(seen.get("addAgentPanel") ?? [])].sort(), ["ARTIFACTS_PANEL_ID", "SUBAGENT_PANEL_ID"]);
  });

  it("unified navigation resolves initial tab and deep-link params cleanly", () => {
    assert.equal(resolveInitialTab(undefined), "accounts");
    assert.equal(resolveInitialTab({}), "accounts");
    assert.equal(resolveInitialTab({ tab: "telemetry" }), "telemetry");
    assert.equal(resolveInitialTab({ tab: "logs" }), "logs");
    assert.equal(resolveInitialTab({ tab: "settings" }), "settings");
    assert.equal(resolveInitialTab({ conversation: "conv-bill-1" }), "accounts");
    assert.equal(resolveInitialTab({ conversationId: "conv-tel-1" }), "telemetry");
    assert.equal(resolveInitialTab({ tab: "logs", conversationId: "conv-tel-1" }), "logs");

    const calls: unknown[] = [];
    const fakeClient = {
      openScreen(arg: unknown) {
        calls.push(arg);
      },
    };
    openUnifiedConsole(fakeClient as never, { tab: "telemetry", conversationId: "abc-123" });
    assert.deepEqual(calls[0], {
      screenId: UNIFIED_SCREEN_ID,
      params: { tab: "telemetry", conversationId: "abc-123" },
    });
    assert.equal(UNIFIED_SCREEN_ID, "dashboard");
    assert.equal(UNIFIED_SETTINGS_ID, "agy-settings");
  });

  it("all client sources across root and sub-plugins (excluding web.ts) pass strict React Native boundary AST audit", () => {
    const repoRoot = resolve(".");
    const globals = new Set(["window", "document", "localStorage", "navigator"]);
    const violations: string[] = [];

    function walkFiles(dir: string): string[] {
      const out: string[] = [];
      if (!existsSync(dir)) return out;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkFiles(full));
        else if (/\.tsx?$/.test(entry.name)) out.push(full);
      }
      return out;
    }

    const sources = [
      resolve("index.client.tsx"),
      ...walkFiles(resolve("client")),
      resolve("plugins/session-stats/index.client.tsx"),
      ...walkFiles(resolve("plugins/session-stats/client")),
      resolve("plugins/agy-auto-compact/index.client.tsx"),
      ...walkFiles(resolve("plugins/agy-auto-compact/client")),
    ].filter((file) => existsSync(file) && !file.endsWith("/web.ts"));
    const program = ts.createProgram(sources, {
      noLib: true,
      noResolve: true,
      types: [],
      jsx: ts.JsxEmit.Preserve,
    });
    const checker = program.getTypeChecker();

    for (const source of sources) {
      const rel = relative(repoRoot, source);
      const sf = program.getSourceFile(source)!;
      for (const stmt of sf.statements) {
        if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const spec = stmt.moduleSpecifier.text;
          if (spec.startsWith("node:") || /(^|\/)server(\/|$)/.test(spec)) {
            violations.push(`${rel}: forbidden import ${spec}`);
          }
        }
      }
      function visit(node: ts.Node) {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          if (/^[a-z]/.test(node.tagName.getText(sf))) {
            violations.push(`${rel}: intrinsic JSX <${node.tagName.getText(sf)}>`);
          }
        } else if (ts.isIdentifier(node)) {
          const isProp = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
          const isField = ts.isPropertyAssignment(node.parent) && node.parent.name === node;
          const isLocal = checker.getSymbolAtLocation(node)?.declarations?.some((d) => d.getSourceFile() === sf);
          if (globals.has(node.text) && !isProp && !isField && !isLocal) {
            violations.push(`${rel}: browser global ${node.text}`);
          }
          if (node.text === "className" || node.text === "onClick") {
            violations.push(`${rel}: web prop ${node.text}`);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(sf);
    }

    assert.deepEqual(violations, []);
  });

  it("usage account filter defaults to all accounts even with multiple signed-in accounts", () => {
    const slots = [
      { kind: "system" as const, isDefaultForNewAgents: true, email: "a@example.com", status: "signed-in" as const },
      { kind: "profile" as const, isDefaultForNewAgents: false, email: "b@example.com", status: "signed-in" as const },
    ];
    const init = initialAccountFilter(slots);
    assert.equal(init.accountId, null);
    assert.equal(init.userPickedAccount, false);

    const synced = updateAccountFilter(init, {
      type: "sync",
      activeEmail: "a@example.com",
      multiple: true,
      observedAt: 1000,
    });
    assert.equal(synced.accountId, null);

    const picked = updateAccountFilter(synced, { type: "pick", accountId: "b@example.com" });
    assert.equal(picked.accountId, "b@example.com");
    assert.equal(picked.userPickedAccount, true);
  });

  it("buildSparklines includes per-bucket cacheHitPct series", () => {
    const base = 1_700_000_000_000;
    const spark = buildSparklines(
      [
        {
          timestampMs: base + 100,
          inputTokens: 100,
          cacheReadTokens: 900,
          totalTokens: 1050,
          costUsd: 0.02,
        } as Parameters<typeof buildSparklines>[0][number],
      ],
      base,
      base + 4000,
      4,
    );
    assert.equal(spark.requests.length, 4);
    assert.equal(spark.cacheHitPct.length, 4);
    assert.equal(spark.cacheHitPct[0], 90);
    assert.equal(spark.cacheHitPct[1], 0);
  });

  it("resolveActiveRate matches Gemini Neon/Carbon display names and responseModel fallback", () => {
    const neon = resolveActiveRate({ model: "Gemini Neon (High)", responseModel: "gemini-4-neon" });
    assert.ok(neon != null);
    assert.equal(neon.input, 3);
    assert.equal(neon.output, 15);

    const fallback = resolveActiveRate({ model: "Custom Alias", responseModel: "gemini-4-neon" });
    assert.ok(fallback != null);
    assert.equal(fallback.input, 3);
  });

  it("PluginLeaseController arbitrates priority ownership and yields to legacy marker until removed", () => {
    const prevPaseo = process.env.PASEO_HOME;
    const fakePaseo = makeTempDir("paseo-lease-");
    process.env.PASEO_HOME = fakePaseo;
    try {
      const low = new PluginLeaseController({
        channel: "paseo-session-stats",
        pluginId: "paseo-session-stats",
        priority: 50,
      });
      const high = new PluginLeaseController({
        channel: "paseo-session-stats",
        pluginId: "agy-telemetry",
        priority: 100,
      });

      assert.equal(low.start().isOwner, true);
      assert.equal(high.start().isOwner, true);
      assert.equal(low.refresh().isOwner, false);
      assert.equal(low.status().ownerPluginId, "agy-telemetry");

      high.stop();
      assert.equal(low.refresh().isOwner, true);
      assert.equal(low.status().ownerPluginId, "paseo-session-stats");
      low.stop();

      // Legacy pre-lease brake-hook-active marker yields until the old plugin shuts down.
      const legacyDir = join(fakePaseo, "plugin-data", "paseo-agy-auto-compact");
      mkdirSync(legacyDir, { recursive: true });
      const markerPath = join(legacyDir, "brake-hook-active");
      writeFileSync(markerPath, "1");

      const integrated = new PluginLeaseController({
        channel: "paseo-agy-auto-compact",
        pluginId: "agy-telemetry",
        priority: 100,
        legacyMarkerFile: "brake-hook-active",
      });
      const first = integrated.start();
      assert.equal(first.isOwner, false);
      assert.equal(first.legacyExternalActive, true);

      rmSync(markerPath, { force: true });
      const second = integrated.refresh();
      assert.equal(second.isOwner, true);
      assert.equal(second.legacyExternalActive, false);
      integrated.stop();

      // Crashed lease-aware plugin leaves BOTH dead owner.json and brake-hook-active:
      // restarting MUST reclaim ownership instead of self-locking as legacy.
      writeFileSync(markerPath, "");
      writeFileSync(
        join(legacyDir, "owner.json"),
        JSON.stringify({
          pluginId: "agy-telemetry",
          pid: 99999999,
          priority: 100,
          startedAtMs: Date.now() - 3_600_000,
          updatedAtMs: Date.now() - 3_600_000,
        }),
      );
      const recovered = new PluginLeaseController({
        channel: "paseo-agy-auto-compact",
        pluginId: "agy-telemetry",
        priority: 100,
        legacyMarkerFile: "brake-hook-active",
      });
      const reclaimed = recovered.start();
      assert.equal(reclaimed.isOwner, true);
      assert.equal(reclaimed.legacyExternalActive, false);
      recovered.stop();
    } finally {
      if (prevPaseo === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseo;
    }
  });

  it("shared/auto-compact helpers parse and format thresholds cleanly", () => {
    assert.deepEqual(parseThresholdInput("272k"), { tokens: 272_000 });
    assert.deepEqual(parseThresholdInput("0.5m"), { tokens: 500_000 });
    assert.deepEqual(parseThresholdInput("320,000"), { tokens: 320_000 });
    assert.deepEqual(parseThresholdInput("10k"), { errorCode: "out_of_range" });
    assert.deepEqual(parseThresholdInput(""), { errorCode: "empty" });
    assert.deepEqual(parseThresholdInput("abc"), { errorCode: "invalid_format" });
    assert.equal(formatTokensCompact(272_000), "272K");
    assert.equal(formatTokensCompact(1_000_000), "1M");
    assert.equal(buildCompactCommand("/compact keep files"), "/compact keep files");
    assert.equal(buildCompactCommand("keep files"), "/compact keep files");
  });

  it("standalone sub-plugins register valid RPCs and yield ownership to agy-telemetry", async () => {
    const prevPaseo = process.env.PASEO_HOME;
    process.env.PASEO_HOME = makeTempDir("paseo-subplugins-");
    try {
      const makeFakeServer = () => {
        const rpcs = new Map<string, (...args: unknown[]) => unknown>();
        const server = {
          registerSettings() {
            return {
              read: async () => ({ status: "ready", values: { includeDesktopApp: true, pricingMode: "promo" } }),
              subscribe: () => () => {},
            };
          },
          handle(contract: { name: string }, handler: (...args: unknown[]) => unknown) {
            rpcs.set(contract.name, handler);
            return () => {};
          },
          addHook() {
            return () => {};
          },
          registerUsageSource() {
            return () => {};
          },
        };
        return { server, rpcs };
      };

      const root = makeFakeServer();
      const stopRoot = contributeServer(root.server as never);

      const stats = makeFakeServer();
      const stopStats = contributeSessionStatsServer(stats.server as never);
      assert.ok(stats.rpcs.has("session-stats.lease"));
      assert.ok(stats.rpcs.has("agy-telemetry.session-batch"));
      const statsLeaseWhileRootRunning = stats.rpcs.get("session-stats.lease")!({}) as {
        isOwner: boolean;
        ownerPluginId: string | null;
      };
      assert.equal(statsLeaseWhileRootRunning.isOwner, false);
      assert.equal(statsLeaseWhileRootRunning.ownerPluginId, "agy-telemetry");

      const compact = makeFakeServer();
      const stopCompact = contributeAutoCompactServer(compact.server as never);
      assert.ok(compact.rpcs.has("status.get"));
      const compactStatusWhileRootRunning = compact.rpcs.get("status.get")!({}) as {
        ownership?: { isOwner: boolean; ownerPluginId: string | null };
      };
      assert.equal(compactStatusWhileRootRunning.ownership?.isOwner, false);
      assert.equal(compactStatusWhileRootRunning.ownership?.ownerPluginId, "agy-telemetry");

      // Stop root agy-telemetry -> both standalone sub-plugins should immediately acquire ownership!
      await stopRoot();

      const statsLeaseAfterRootStop = stats.rpcs.get("session-stats.lease")!({}) as {
        isOwner: boolean;
        ownerPluginId: string | null;
      };
      assert.equal(statsLeaseAfterRootStop.isOwner, true);
      assert.equal(statsLeaseAfterRootStop.ownerPluginId, "paseo-session-stats");

      const compactStatusAfterRootStop = compact.rpcs.get("status.get")!({}) as {
        ownership?: { isOwner: boolean; ownerPluginId: string | null };
      };
      assert.equal(compactStatusAfterRootStop.ownership?.isOwner, true);
      assert.equal(compactStatusAfterRootStop.ownership?.ownerPluginId, "paseo-agy-auto-compact");

      stopStats();
      stopCompact();
    } finally {
      if (prevPaseo === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseo;
    }
  });

  it("installAutoCompactHook materializes embedded brake script even outside plugin cwd", () => {
    const prevPaseo = process.env.PASEO_HOME;
    const prevGeminiDir = process.env.ANTIGRAVITY_GEMINI_DIR;
    const prevCwd = process.cwd();
    const root = makeTempDir("agy-hook-install-");
    const fakePaseo = join(root, "paseo");
    const fakeGemini = join(root, "gemini");
    const isolatedCwd = join(root, "unrelated-cwd");
    mkdirSync(fakePaseo, { recursive: true });
    mkdirSync(fakeGemini, { recursive: true });
    mkdirSync(isolatedCwd, { recursive: true });

    process.env.PASEO_HOME = fakePaseo;
    process.env.ANTIGRAVITY_GEMINI_DIR = fakeGemini;
    process.chdir(isolatedCwd);
    try {
      // Directly exercise the embedded fallback (bundled runtime with no disk scripts/ dir)
      const fallbackPath = materializeHookScriptToDataDir(null);
      assert.equal(fallbackPath, getInstalledHookScriptPath());
      assert.equal(existsSync(fallbackPath), true);
      const embeddedSource = readFileSync(fallbackPath, "utf8");
      assert.ok(embeddedSource.includes("paseo-agy-auto-compact"));

      // Exercise full hook installation into an isolated hooks.json
      const result = installAutoCompactHook();
      assert.equal(result.hookInstalled, true);
      assert.equal(result.code, "installed");
      assert.equal(existsSync(join(fakeGemini, "config", "hooks.json")), true);
    } finally {
      process.chdir(prevCwd);
      if (prevPaseo === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseo;
      if (prevGeminiDir === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
      else process.env.ANTIGRAVITY_GEMINI_DIR = prevGeminiDir;
    }
  });

  it("OMP Ultra monthly allowance parses and merges only onto matching Ultra accounts without affecting routing pools", () => {
    const sample = JSON.stringify({
      reports: [
        {
          provider: "google-ai-ultra",
          fetchedAt: 1797775522124,
          metadata: { email: "UltraUser@Example.com" },
          limits: [
            {
              id: "monthly",
              window: { id: "monthly", resetsAt: 1798790400000 },
              amount: { remainingFraction: 0.71 },
            },
          ],
        },
        {
          provider: "anthropic",
          fetchedAt: 1797775522124,
          limits: [{ id: "5h", amount: { remainingFraction: 0.5 } }],
        },
      ],
    });

    const parsed = parseOmpUltraAllowances(sample);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.email, "ultrauser@example.com");
    assert.equal(parsed[0]?.remainingFraction, 0.71);
    assert.equal(parsed[0]?.resetTime, new Date(1798790400000).toISOString());

    const baseQuota: QuotaGroup[] = [
      {
        name: "Gemini Models",
        buckets: [{ id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: null, disabled: false }],
      },
      {
        name: "Claude and GPT models",
        buckets: [{ id: "claude-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false }],
      },
    ];

    assert.equal(isUltraPlan("Google AI Ultra"), true);
    assert.equal(isUltraPlan("Google AI Pro"), false);

    // Non-Ultra plan does not get the monthly allowance group.
    assert.equal(
      mergeUltraAllowanceQuota(baseQuota, { plan: "Google AI Pro", email: "ultrauser@example.com" }, parsed),
      baseQuota,
    );
    // Wrong email on Ultra plan does not get another email's monthly allowance.
    assert.equal(
      mergeUltraAllowanceQuota(baseQuota, { plan: "Google AI Ultra", email: "other@example.com" }, parsed),
      baseQuota,
    );

    const merged = mergeUltraAllowanceQuota(
      baseQuota,
      { plan: "Google AI Ultra", email: "ultrauser@example.com" },
      parsed,
    );
    assert.ok(merged);
    assert.equal(merged.length, 3);
    const ultra = ultraMonthlyGroup(merged);
    assert.ok(ultra);
    assert.equal(ultra.name, OMP_ULTRA_GROUP_NAME);
    assert.equal(ultra.buckets[0]?.id, OMP_ULTRA_BUCKET_ID);
    assert.equal(ultra.buckets[0]?.remainingFraction, 0.71);

    // Routing pool matching must ignore the Ultra monthly group.
    assert.equal(groupForPool(merged, "gemini")?.name, "Gemini Models");
    assert.equal(groupForPool(merged, "third-party")?.name, "Claude and GPT models");
  });

  it("detects external antigravity-accounts plugin and yields console hooks/usage source while keeping telemetry and auto-compact active", async () => {
    const prevPaseo = process.env.PASEO_HOME;
    const fakePaseo = makeTempDir("paseo-ext-console-");
    const extPluginDir = join(fakePaseo, "custom-console-dir");
    mkdirSync(extPluginDir, { recursive: true });
    writeFileSync(
      join(extPluginDir, "paseo-plugin.json"),
      JSON.stringify({ id: "antigravity-accounts", name: "Antigravity Console" }),
    );

    // 1. Disabled external console -> inactive
    writeFileSync(
      join(fakePaseo, "config.json"),
      JSON.stringify({
        pluginsEnabled: true,
        plugins: {
          "agy-telemetry": { source: "directory", path: "/tmp/self", enabled: true },
          "antigravity-accounts": { source: "directory", path: extPluginDir, enabled: false },
        },
      }),
    );
    assert.deepEqual(detectExternalConsole(fakePaseo), { active: false, pluginId: null });

    // 2. Custom id detected via manifest id === "antigravity-accounts"
    writeFileSync(
      join(fakePaseo, "config.json"),
      JSON.stringify({
        pluginsEnabled: true,
        plugins: {
          "agy-telemetry": { source: "directory", path: "/tmp/self", enabled: true },
          "my-console": { source: "directory", path: extPluginDir, enabled: true },
        },
      }),
    );
    assert.deepEqual(detectExternalConsole(fakePaseo), { active: true, pluginId: "my-console" });

    // 3. Standard antigravity-accounts enabled -> server yields console hooks & usage source
    writeFileSync(
      join(fakePaseo, "config.json"),
      JSON.stringify({
        pluginsEnabled: true,
        plugins: {
          "agy-telemetry": { source: "directory", path: "/tmp/self", enabled: true },
          "antigravity-accounts": { source: "directory", path: extPluginDir, enabled: true },
        },
      }),
    );

    process.env.PASEO_HOME = fakePaseo;
    try {
      const rpcs = new Map<string, (...args: unknown[]) => unknown>();
      const hookNames: string[] = [];
      const registeredSources: Array<{ id: string; discover: (scope: { kind: string }) => Promise<unknown[]> }> = [];

      const fakeServer = {
        registerSettings() {
          return {
            read: async () => ({ status: "ready", values: { includeDesktopApp: true, pricingMode: "promo" } }),
            subscribe: () => () => {},
          };
        },
        handle(contract: { name: string }, handler: (...args: unknown[]) => unknown) {
          rpcs.set(contract.name, handler);
          return () => {};
        },
        addHook(name: string) {
          hookNames.push(name);
          return () => {};
        },
        registerUsageSource(source: { id: string; discover: (scope: { kind: string }) => Promise<unknown[]> }) {
          registeredSources.push(source);
          return () => {};
        },
      };

      const stop = contributeServer(fakeServer as never);
      assert.equal(registeredSources.length, 1);
      assert.equal(registeredSources[0]?.id, "agy-telemetry-accounts");
      assert.notEqual(registeredSources[0]?.id, "antigravity-accounts");
      assert.deepEqual(await registeredSources[0]!.discover({ kind: "global" }), []);
      assert.equal(hookNames.includes("agent.create.before"), false);
      assert.equal(hookNames.includes("agent.archive.after"), false);
      assert.ok(hookNames.includes("agent.open.before"));
      assert.ok(hookNames.includes("agent.turn.before"));
      assert.ok(hookNames.includes("agent.turn.after"));
      assert.ok(rpcs.has("console.ownership"));
      assert.ok(rpcs.has("agy-telemetry.session-batch"));
      assert.ok(rpcs.has("auto-compact.get"));
      const ownership = rpcs.get("console.ownership")!({}) as { active: boolean; pluginId: string | null };
      assert.deepEqual(ownership, { active: true, pluginId: "antigravity-accounts" });
      await stop();
    } finally {
      if (prevPaseo === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseo;
    }
  });

  it("normalizes Antigravity provider strings and resolves/stamps unstamped switched AGY agents", async () => {
    assert.equal(isAntigravityProvider("antigravity"), true);
    assert.equal(isAntigravityProvider("antigravity/gemini-4-neon"), true);
    assert.equal(isAntigravityProvider("Antigravity"), true);
    assert.equal(isAntigravityProvider("agy"), true);
    assert.equal(isAntigravityProvider("antigravity-acp"), true);
    assert.equal(isAntigravityProvider("devin-acp"), false);
    assert.equal(isAntigravityProvider("omp"), false);
    assert.equal(isAntigravityProvider(null), false);

    // Switched AGY agent has empty metadata (no antigravity-accounts.agentId yet), yet resolves cleanly
    const store = new TelemetryStore();
    store.trackAgentsBatch(["switched-agy-1", "other-devin-1"]);
    const switchedComposer = {
      context: "agent",
      prompt: "",
      agent: {
        provider: "antigravity",
        model: "claude-opus-5-5",
        mode: "full-access",
        thinking: "high",
        options: {},
        metadata: {},
      },
    };
    const devinComposer = {
      context: "agent",
      prompt: "",
      agent: {
        provider: "devin-acp",
        model: "fusion",
        mode: "bypass",
        thinking: "high",
        options: {},
        metadata: {},
      },
    };
    const resolvedId = store.resolveComposerAgentId(switchedComposer, (id) =>
      id === "switched-agy-1" ? [{ ...switchedComposer }] : id === "other-devin-1" ? [devinComposer] : [],
    );
    assert.equal(resolvedId, "switched-agy-1");

    // AgentIdStamper.stampBatch backfills unstamped AGY agents once and skips already-stamped agents
    const pending = new PendingSwitches();
    const stamper = new AgentIdStamper(pending);
    const writes: Array<{ id: string; metadata: Record<string, unknown> }> = [];
    const refreshed: string[] = [];
    const agentState: Record<string, { provider: string; status: string; metadata: Record<string, unknown> }> = {
      "switched-agy-1": { provider: "antigravity", status: "idle", metadata: {} },
      "other-devin-1": { provider: "devin-acp", status: "idle", metadata: {} },
    };
    const fakePaseo = {
      agents: {
        ref(id: string) {
          return {
            async refresh() {
              refreshed.push(id);
              const entry = agentState[id];
              return entry ? { agent: { id, archivedAt: null, ...entry } } : null;
            },
            async setMetadata(patch: Record<string, unknown>) {
              writes.push({ id, metadata: patch });
              agentState[id]!.metadata = { ...agentState[id]!.metadata, ...patch };
            },
          };
        },
      },
    };

    stamper.stampBatch(fakePaseo as never, ["switched-agy-1", "other-devin-1"]);
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(writes, [{ id: "switched-agy-1", metadata: { [AGENT_ID_METADATA_KEY]: "switched-agy-1" } }]);

    // Second batch call should skip already-stamped switched-agy-1
    const refreshesBefore = refreshed.length;
    stamper.stampBatch(fakePaseo as never, ["switched-agy-1"]);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(refreshed.length, refreshesBefore);

    stamper.dispose();
    pending.dispose();
  });

  it("computes subagent TPS, TTFT, cache hit rate, thinking tokens, and recent samples from SQLite DB", async () => {
    const req = createRequire(import.meta.url);
    const bunSqlite = req("bun:sqlite") as {
      Database: new (path: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...args: unknown[]): void };
        close(): void;
      };
    };
    const { Database } = bunSqlite;
    const encodeVarint = (value: number): Buffer => {
      const out: number[] = [];
      let v = value;
      while (v >= 0x80) {
        out.push((v & 0x7f) | 0x80);
        v = Math.floor(v / 128);
      }
      out.push(v & 0x7f);
      return Buffer.from(out);
    };
    const encodeFieldVarint = (field: number, value: number): Buffer =>
      Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
    const encodeFieldBytes = (field: number, payload: Buffer | string): Buffer => {
      const buf = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
      return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(buf.length), buf]);
    };
    const encodeDuration = (sec: number, nanos = 0): Buffer =>
      Buffer.concat([
        ...(sec ? [encodeFieldVarint(1, sec)] : []),
        ...(nanos ? [encodeFieldVarint(2, nanos)] : []),
      ]);

    const root = makeTempDir("agy-subagent-stats-");
    const convDir = join(root, "conversations");
    mkdirSync(convDir, { recursive: true });
    const subId = "11111111-2222-3333-4444-555555555555";
    const dbPath = join(convDir, `${subId}.db`);

    const makeGen = (opts: {
      input: number;
      output: number;
      cached: number;
      thinking: number;
      ttftSec: number;
      streamSec: number;
      model: string;
      responseId: string;
    }): Buffer => {
      const usage = Buffer.concat([
        encodeFieldVarint(2, opts.input),
        encodeFieldVarint(3, opts.output),
        encodeFieldVarint(5, opts.cached),
        encodeFieldVarint(9, opts.thinking),
      ]);
      const chat = Buffer.concat([
        encodeFieldBytes(4, usage),
        encodeFieldBytes(11, encodeDuration(opts.ttftSec)),
        encodeFieldBytes(12, encodeDuration(opts.streamSec)),
        encodeFieldBytes(19, opts.model),
        encodeFieldBytes(21, "Gemini 4 Neon"),
      ]);
      return Buffer.concat([
        encodeFieldBytes(1, chat),
        encodeFieldBytes(4, opts.responseId),
      ]);
    };

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    `);
    const insGen = db.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)");
    const g0 = makeGen({
      input: 1000,
      output: 500,
      cached: 9000,
      thinking: 200,
      ttftSec: 2,
      streamSec: 3,
      model: "gemini-pro-orchestrator-neon",
      responseId: "resp-0",
    });
    const g1 = makeGen({
      input: 2000,
      output: 1200,
      cached: 18000,
      thinking: 400,
      ttftSec: 1,
      streamSec: 5,
      model: "gemini-pro-orchestrator-neon",
      responseId: "resp-1",
    });
    insGen.run(0, g0, g0.length);
    insGen.run(1, g1, g1.length);
    db.close();

    const reader = new UsageStatsReader(undefined, { roots: [root] });
    const result = await reader.conversationCost(subId);
    assert.ok(result);
    assert.equal(result.stats.requests, 2);
    assert.equal(result.stats.timedRequests, 2);
    // Call 0: 500 / (2+3) = 100 tok/s; Call 1: 1200 / (1+5) = 200 tok/s
    // Avg: 1700 / 11 = 154.545... tok/s
    assert.ok(Math.abs((result.stats.avgTps ?? 0) - 1700 / 11) < 1e-6);
    assert.ok(Math.abs((result.stats.peakTps ?? 0) - 200) < 1e-6);
    assert.ok(Math.abs((result.stats.lastTps ?? 0) - 200) < 1e-6);
    assert.ok(Math.abs((result.stats.avgTtftSeconds ?? 0) - 1.5) < 1e-6);
    // Cached = 27000, input = 3000 -> cache hit = 27000 / 30000 = 0.9
    assert.ok(Math.abs((result.stats.cacheHitRate ?? 0) - 0.9) < 1e-6);
    assert.equal(result.stats.thinkingTokens, 600);
    assert.equal(result.stats.modelSeconds, 11);
    assert.equal(result.telemetry.recent.length, 2);
    assert.equal(result.telemetry.contextUsed, 21200);
    assert.equal(result.telemetry.contextSize, 1_048_576);

    const parsedSummary = subagentSummarySchema.parse({
      id: subId,
      parentId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      depth: 1,
      role: "Reviewer",
      type: "research",
      task: "Audit implementation",
      state: "done",
      phase: null,
      activity: null,
      steps: 10,
      tools: 4,
      model: "gemini-pro-orchestrator-neon",
      inputTokens: 3000,
      outputTokens: 1700,
      cachedTokens: 27000,
      startedAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-23T00:01:00.000Z",
      reportedAt: "2026-12-23T00:01:00.000Z",
      estimatedCostUsd: result.cost,
      pricedRequests: result.pricedRequests,
      unpricedRequests: result.unpricedRequests,
      stats: result.stats,
    });
    assert.equal(parsedSummary.stats?.requests, 2);

    const parsedDetail = subagentDetailSchema.parse({
      summary: parsedSummary,
      entries: [],
      report: null,
      artifacts: [],
      truncated: false,
      totalEntries: 0,
      telemetry: result.telemetry,
    });
    assert.equal(parsedDetail.telemetry?.recent.length, 2);
  });

  it("pre-selects, cancels, and routes Antigravity accounts during non-AGY provider switches", async () => {
    const prevPaseo = process.env.PASEO_HOME;
    const fakePaseoHome = makeTempDir("agy-switch-routing-");
    process.env.PASEO_HOME = fakePaseoHome;
    try {
      const accA = "a11111111";
      const accB = "a22222222";
      const records = new Map<string, { id: string; label: string; unsafeDetail: null }>([
        [accA, { id: accA, label: "Account A", unsafeDetail: null }],
        [accB, { id: accB, label: "Account B", unsafeDetail: null }],
      ]);
      const fakeService = {
        store: {
          get: (id: string) => records.get(id) ?? null,
          isWritable: () => true,
        },
        init: async () => undefined,
        assertAccountOpenable: () => undefined,
        isSystemHidden: () => false,
        isRemoving: () => false,
        isUnsafe: () => false,
        knownStatus: () => "signed-in" as const,
        requireAccount: (id: string) => (id === "default" ? null : records.get(id) ?? null),
        labelOf: (id: string) => (id === "default" ? "System" : records.get(id)?.label ?? id),
        quotaFor: async () => ({ status: "signed-in" as const, timedOut: false }),
        hasSignInFile: async () => true,
        ensureAccountProfile: async () => undefined,
        fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order" as const, preemptiveThreshold: 0 }),
        currentRevision: () => 1,
        workspaceDefaultFor: (wsId?: string | null) => (wsId === "ws-override" ? accB : null),
        state: async () => ({
          defaultAccountId: accA,
          accounts: [
            { id: accA, kind: "profile" as const, usable: true, status: "signed-in" as const },
            { id: accB, kind: "profile" as const, usable: true, status: "signed-in" as const },
          ],
        }),
      };

      const makeFakePaseo = (initialAgents: Record<string, { provider: string; model: string | null; metadata: Record<string, unknown> }>) => {
        let reloadCalls = 0;
        const metadataWrites: Array<{ id: string; patch: Record<string, unknown> }> = [];
        const agents = new Map(
          Object.entries(initialAgents).map(([id, state]) => [
            id,
            {
              id,
              provider: state.provider,
              model: state.model,
              status: "idle",
              archivedAt: null,
              updatedAt: "2026-12-23T00:00:00.000Z",
              metadata: { ...state.metadata },
            },
          ]),
        );
        const paseo = {
          agents: {
            ref(id: string) {
              return {
                async refresh() {
                  const agent = agents.get(id);
                  return agent ? { agent: { ...agent, metadata: { ...agent.metadata } } } : null;
                },
                async setMetadata(patch: Record<string, unknown>) {
                  metadataWrites.push({ id, patch });
                  const agent = agents.get(id);
                  if (!agent) return;
                  for (const [k, v] of Object.entries(patch)) {
                    if (v === null) delete agent.metadata[k];
                    else agent.metadata[k] = v;
                  }
                },
                async reload() {
                  reloadCalls += 1;
                },
              };
            },
          },
        };
        return { paseo, agents, metadataWrites, getReloadCalls: () => reloadCalls };
      };

      // 1. switchAgentAccount & cancelPendingSwitch on non-AGY OMP agent
      const pending1 = new PendingSwitches(() => false);
      const host1 = makeFakePaseo({
        "omp-1": { provider: "omp/google-ai-ultra/gemini-helium", model: "google-ai-ultra/gemini-helium", metadata: {} },
      });

      const first = await switchAgentAccount(host1.paseo as never, fakeService as never, pending1, {
        agentId: "omp-1",
        accountId: accA,
        when: "now",
      });
      assert.deepEqual(first, { result: "scheduled", accountLabel: "Account A" });
      assert.equal(host1.getReloadCalls(), 0);
      assert.equal(pendingAccountIdFromMetadata(host1.agents.get("omp-1")!.metadata), accA);

      const repeat = await switchAgentAccount(host1.paseo as never, fakeService as never, pending1, {
        agentId: "omp-1",
        accountId: accA,
        when: "now",
      });
      assert.deepEqual(repeat, { result: "unchanged", accountLabel: "Account A" });
      assert.equal(host1.getReloadCalls(), 0);

      const fallbackAttempt = await switchAgentAccount(host1.paseo as never, fakeService as never, pending1, {
        agentId: "omp-1",
        accountId: accB,
        source: "fallback",
        when: "now",
      });
      assert.deepEqual(fallbackAttempt, { result: "busy", accountLabel: "Account B" });
      assert.equal(pendingAccountIdFromMetadata(host1.agents.get("omp-1")!.metadata), accA);

      const cancelled = await cancelPendingSwitch(host1.paseo as never, pending1, "omp-1");
      assert.deepEqual(cancelled, { cancelled: true });
      assert.equal(host1.agents.get("omp-1")!.metadata[PENDING_ACCOUNT_METADATA_KEY], undefined);
      await pending1.dispose();

      // 2. agent.open.before during Paseo provider switch (OMP -> Antigravity)
      const pending2 = new PendingSwitches(() => false);
      const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
      const fakeServer = {
        addHook(name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) {
          hooks.set(name, fn);
          return () => hooks.delete(name);
        },
      };
      const seenModels: Array<string | null | undefined> = [];
      const fakeFallback = {
        remainingQuota: () => 1,
        lowQuotaTarget: async () => null,
        supportsModel: (_id: string, model?: string | null) => {
          seenModels.push(model);
          return !model || !model.includes("gemini-helium");
        },
        isEligible: () => true,
        healthOf: async (_id: string, model?: string | null) => {
          seenModels.push(model);
          return null;
        },
        pickHealthyNext: async () => null,
        pickHealthyBest: async () => accA,
        noteOpen: async () => undefined,
      };
      const removers = registerHooks(fakeServer as never, fakeService as never, pending2, fakeFallback);
      const openBefore = hooks.get("agent.open.before")!;
      assert.ok(openBefore);

      const host2 = makeFakePaseo({
        "omp-preselected": {
          provider: "omp/google-ai-ultra/gemini-helium",
          model: "google-ai-ultra/gemini-helium",
          metadata: { [PENDING_ACCOUNT_METADATA_KEY]: { accountId: accB, requestId: "req-b", source: "user" } },
        },
        "omp-default": {
          provider: "omp/google-ai-ultra/gemini-helium",
          model: "google-ai-ultra/gemini-helium",
          metadata: {},
        },
        "omp-ws-default": {
          provider: "omp/google-ai-ultra/gemini-helium",
          model: "google-ai-ultra/gemini-helium",
          metadata: {},
        },
      });
      const signal = new AbortController().signal;

      // 2a. Pre-selected account wins & old OMP model is never checked against AGY supportsModel
      const resPre = (await openBefore(
        {
          request: {
            agentId: "omp-preselected",
            provider: "antigravity",
            workspaceId: "ws-default",
            reason: "create",
            purpose: "interactive",
            env: {},
            metadata: host2.agents.get("omp-preselected")!.metadata,
          },
        },
        { paseo: host2.paseo, signal },
      )) as { env: Record<string, string> };
      assert.ok(resPre.env.HOME?.includes(accB), `expected env.HOME to include ${accB}, got ${resPre.env.HOME}`);
      assert.ok(seenModels.every((m) => m === null));

      // 2b. No prior AGY metadata -> uses global default account (accA) rather than SYSTEM_ACCOUNT_ID
      const resGlobal = (await openBefore(
        {
          request: {
            agentId: "omp-default",
            provider: "antigravity",
            workspaceId: "ws-default",
            reason: "create",
            purpose: "interactive",
            env: {},
            metadata: {},
          },
        },
        { paseo: host2.paseo, signal },
      )) as { env: Record<string, string> };
      assert.ok(resGlobal.env.HOME?.includes(accA), `expected env.HOME to include ${accA}, got ${resGlobal.env.HOME}`);

      // 2c. Workspace override default -> uses accB
      const resWs = (await openBefore(
        {
          request: {
            agentId: "omp-ws-default",
            provider: "antigravity",
            workspaceId: "ws-override",
            reason: "create",
            purpose: "interactive",
            env: {},
            metadata: {},
          },
        },
        { paseo: host2.paseo, signal },
      )) as { env: Record<string, string> };
      assert.ok(resWs.env.HOME?.includes(accB), `expected env.HOME to include ${accB}, got ${resWs.env.HOME}`);
      assert.ok(seenModels.every((m) => m === null));

      for (const remove of removers) await remove();
    } finally {
      if (prevPaseo === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseo;
    }
  });

  it("supports per-model thresholds, 384K default, Claude 1M windows, and safe hooks.json installation", async () => {
    assert.equal(DEFAULT_THRESHOLD_TOKENS, 384_000);

    // canonicalModelRuleKey strips antigravity/ prefix and effort suffixes
    assert.equal(canonicalModelRuleKey("antigravity/claude-opus-5-5-high"), "claude-opus-5-5");
    assert.equal(canonicalModelRuleKey("gemini-4-neon-xhigh"), "gemini-4-neon");
    assert.equal(canonicalModelRuleKey("gemini-4-carbon-max"), "gemini-4-carbon");
    assert.equal(canonicalModelRuleKey("gemini-helium-medium"), "gemini-helium");
    assert.equal(canonicalModelRuleKey("gemini-4-hydrogen-low"), "gemini-4-hydrogen");
    assert.equal(canonicalModelRuleKey("gemini-4-neon-minimal"), "gemini-4-neon");
    assert.equal(canonicalModelRuleKey("gemini-4-neon-auto"), "gemini-4-neon");

    // resolveThresholdForModel: exact beats substring, longest substring wins, antigravity/ ignored, fallback to global
    const cfg = {
      thresholdTokens: DEFAULT_THRESHOLD_TOKENS,
      modelThresholds: {
        claude: 300_000,
        "claude-opus-5-5": 256_000,
        "claude-opus-5-5-high": 220_000,
        "gemini-4-neon": 512_000,
      },
    };
    assert.deepEqual(resolveThresholdForModel(cfg, "antigravity/claude-opus-5-5-high"), {
      tokens: 220_000,
      matchedModelKey: "claude-opus-5-5-high",
    });
    assert.deepEqual(resolveThresholdForModel(cfg, "claude-opus-5-5-xhigh"), {
      tokens: 256_000,
      matchedModelKey: "claude-opus-5-5",
    });
    assert.deepEqual(resolveThresholdForModel(cfg, "antigravity/claude-sonnet-5-5"), {
      tokens: 300_000,
      matchedModelKey: "claude",
    });
    assert.deepEqual(resolveThresholdForModel(cfg, "antigravity/gemini-4-neon-medium"), {
      tokens: 512_000,
      matchedModelKey: "gemini-4-neon",
    });
    assert.deepEqual(resolveThresholdForModel(cfg, "gemini-helium"), {
      tokens: 384_000,
      matchedModelKey: null,
    });

    // Claude context windows are 1M, not 200K
    assert.equal(windowForModel("claude-opus-5-5-high"), 1_000_000);
    assert.equal(windowForModel("claude-sonnet-5-5"), 1_000_000);
    assert.equal(inferContextWindowTokens("claude-opus-5-5"), 1_000_000);

    // installAutoCompactHook refuses invalid JSON and backs up valid hooks.json
    const prevPaseo = process.env.PASEO_HOME;
    const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
    const fakePaseo = makeTempDir("paseo-hook-safe-");
    const fakeGemini = makeTempDir("gemini-hook-safe-");
    const configDir = join(fakeGemini, "config");
    mkdirSync(configDir, { recursive: true });
    const hooksPath = join(configDir, "hooks.json");
    process.env.PASEO_HOME = fakePaseo;
    process.env.ANTIGRAVITY_GEMINI_DIR = fakeGemini;
    try {
      const broken = "{broken";
      writeFileSync(hooksPath, broken, "utf8");
      const invalidRes = await installAutoCompactHook();
      assert.equal(invalidRes.hookInstalled, false);
      assert.equal(invalidRes.code, "hooks_file_invalid");
      assert.equal(readFileSync(hooksPath, "utf8"), broken);

      const original = JSON.stringify({ other: { PreInvocation: [] } }, null, 2);
      writeFileSync(hooksPath, original, "utf8");
      const installedRes = await installAutoCompactHook();
      assert.equal(installedRes.hookInstalled, true);
      assert.equal(installedRes.code, "installed");
      assert.equal(readFileSync(`${hooksPath}.bak`, "utf8"), original);
      const updated = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
      assert.ok("other" in updated);
      assert.ok("paseo-agy-auto-compact" in updated);

      // Broken hook script path is detected as unhealthy and repaired cleanly on reinstall
      writeFileSync(
        hooksPath,
        JSON.stringify({
          other: { PreInvocation: [{ type: "command", command: "echo keep", timeout: 5 }] },
          "paseo-agy-auto-compact": {
            PreInvocation: [
              {
                type: "command",
                command: "node /tmp/deleted-dir-123/agy-pre-invocation-brake.mjs",
                timeout: 5,
              },
            ],
          },
        }),
        "utf8",
      );
      const repaired = await installAutoCompactHook();
      assert.equal(repaired.hookInstalled, true);
      assert.equal(repaired.code, "installed");
      const repairedJson = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<
        string,
        { PreInvocation?: Array<{ command: string }> }
      >;
      assert.equal(repairedJson.other?.PreInvocation?.[0]?.command, "echo keep");
      assert.equal(repairedJson["paseo-agy-auto-compact"]?.PreInvocation?.length, 1);
      assert.ok(
        repairedJson["paseo-agy-auto-compact"]?.PreInvocation?.[0]?.command.includes(
          "plugin-data/paseo-agy-auto-compact/agy-pre-invocation-brake.mjs",
        ),
      );
    } finally {
      if (prevPaseo === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseo;
      if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
      else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    }
  });

  it("avoids blocking quotaFor probes during switchAgentAccount and serves dashboard APIs asynchronously", async () => {
    const accA = "a11111111";
    const records = new Map<string, { id: string; label: string; unsafeDetail: null }>([
      [accA, { id: accA, label: "Account A", unsafeDetail: null }],
    ]);
    let hasFile = true;
    let known: "signed-in" | "signed-out" | "unknown" = "signed-in";
    let stale = true;
    let quotaCalls = 0;
    let bgRefreshCalls = 0;
    let quotaResult: "signed-in" | "signed-out" = "signed-in";

    const fakeService = {
      store: {
        get: (id: string) => records.get(id) ?? null,
        isWritable: () => true,
      },
      init: async () => undefined,
      assertAccountOpenable: () => undefined,
      isSystemHidden: () => false,
      isRemoving: () => false,
      isUnsafe: () => false,
      knownStatus: () => known,
      isQuotaStale: () => stale,
      refreshOne: async () => {
        bgRefreshCalls += 1;
      },
      requireAccount: (id: string) => records.get(id) ?? null,
      labelOf: (id: string) => records.get(id)?.label ?? id,
      quotaFor: async () => {
        quotaCalls += 1;
        return { status: quotaResult, timedOut: false };
      },
      hasSignInFile: async () => hasFile,
      ensureAccountProfile: async () => undefined,
    };

    const makeHost = () => {
      const metadata: Record<string, unknown> = {};
      return {
        metadata,
        paseo: {
          agents: {
            ref() {
              return {
                async refresh() {
                  return {
                    agent: {
                      id: "omp-fast-switch",
                      provider: "omp/google-ai-ultra/gemini-helium",
                      model: "google-ai-ultra/gemini-helium",
                      status: "idle",
                      archivedAt: null,
                      updatedAt: "2026-12-24T00:00:00.000Z",
                      metadata: { ...metadata },
                    },
                  };
                },
                async setMetadata(patch: Record<string, unknown>) {
                  for (const [k, v] of Object.entries(patch)) {
                    if (v === null) delete metadata[k];
                    else metadata[k] = v;
                  }
                },
                async reload() {},
              };
            },
          },
        },
      };
    };

    // 1. signed-in with stale quota -> skips quotaFor, triggers background refreshOne
    const pending = new PendingSwitches(() => false);
    const host1 = makeHost();
    const res1 = await switchAgentAccount(host1.paseo as never, fakeService as never, pending, {
      agentId: "omp-fast-switch",
      accountId: accA,
      when: "now",
    });
    assert.deepEqual(res1, { result: "scheduled", accountLabel: "Account A" });
    assert.equal(quotaCalls, 0);
    assert.equal(bgRefreshCalls, 1);

    // 2. unknown status with sign-in file -> also skips blocking quotaFor
    known = "unknown";
    stale = false;
    const host2 = makeHost();
    const res2 = await switchAgentAccount(host2.paseo as never, fakeService as never, pending, {
      agentId: "omp-fast-switch-2",
      accountId: accA,
      when: "now",
    });
    assert.deepEqual(res2, { result: "scheduled", accountLabel: "Account A" });
    assert.equal(quotaCalls, 0);

    // 3. missing sign-in file -> fails fast without calling quotaFor
    hasFile = false;
    known = "signed-out";
    await assert.rejects(
      switchAgentAccount(makeHost().paseo as never, fakeService as never, pending, {
        agentId: "omp-fast-switch-3",
        accountId: accA,
        when: "now",
      }),
      /Sign in to/,
    );
    assert.equal(quotaCalls, 0);

    // 4. signed-out with sign-in file -> probes quotaFor; recovers when signed-in, rejects when signed-out
    hasFile = true;
    quotaResult = "signed-in";
    const res4 = await switchAgentAccount(makeHost().paseo as never, fakeService as never, pending, {
      agentId: "omp-fast-switch-4",
      accountId: accA,
      when: "now",
    });
    assert.deepEqual(res4, { result: "scheduled", accountLabel: "Account A" });
    assert.equal(quotaCalls, 1);

    quotaResult = "signed-out";
    await assert.rejects(
      switchAgentAccount(makeHost().paseo as never, fakeService as never, pending, {
        agentId: "omp-fast-switch-5",
        accountId: accA,
        when: "now",
      }),
      /Sign in to/,
    );
    assert.equal(quotaCalls, 2);
    await pending.dispose();

    // 5. Async dashboard APIs resolve cleanly
    const summaryPromise = getDashboardSummary(
      { range: "7d", source: "cli", pricingMode: "promo" },
      false,
    );
    assert.ok(summaryPromise instanceof Promise);
    const summary = await summaryPromise;
    assert.ok(summary && typeof summary.meta.generatedAtMs === "number");

    const mdPromise = exportDashboardMarkdown(
      { range: "7d", source: "cli", currency: "USD", tokenUnit: "kmb", pricingMode: "promo" },
      false,
    );
    assert.ok(mdPromise instanceof Promise);
    const md = await mdPromise;
    assert.ok(md.includes("# AGY Powertools"));
  });
});
