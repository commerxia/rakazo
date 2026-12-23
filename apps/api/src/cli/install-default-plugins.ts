// `docker compose exec api node dist/cli/install-default-plugins.js --email <email> --space <spaceId>`
// (or `--user <userId>`): gives a person the deployment's default plugins (`RAKAZO_DEFAULT_PLUGINS`)
// in a Space they are a member of, as first login and enrollment do. For people who joined a
// shared Space before enrollment installed them.
import { parseArgs } from "node:util";
import type { JobPublisher } from "@rakazo/adapter-kit";
import {
  contentKeyProviderFromEnv,
  fetchGitHubRepo,
  startSecretStore,
  unwrapEnvFromKeyManager,
  withSecretPersistence,
} from "@rakazo/adapters";
import {
  createDb,
  installAuditEventStore,
  installSecurityEventStore,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { installDefaultPlugins } from "../account/default-plugins.js";
import { loadEnv } from "../env.js";
import { withListedServers } from "../integrations/plugin-submissions.js";

const USAGE =
  "Usage: install-default-plugins.js (--user <userId> | --email <email>) --space <spaceId>\n";
let args: { user?: string; email?: string; space?: string };
try {
  args = parseArgs({
    args: process.argv.slice(2),
    options: { user: { type: "string" }, email: { type: "string" }, space: { type: "string" } },
  }).values;
} catch {
  process.stderr.write(USAGE);
  process.exit(2);
}
const { user: userId, email, space: spaceId } = args;
if (!spaceId || (!userId && !email) || (userId && email)) {
  process.stderr.write(USAGE);
  process.exit(2);
}

await unwrapEnvFromKeyManager();
const env = loadEnv();
if (!env.defaultPlugins.length) {
  process.stderr.write("RAKAZO_DEFAULT_PLUGINS is empty; nothing to install\n");
  process.exit(1);
}
const db = createDb(env.databaseUrl, {
  keyProvider: contentKeyProviderFromEnv(),
  encryptContent: env.contentEncryption,
});
const secrets = await startSecretStore(env.encryptionKey, process.env);
const noCleanupJobs: JobPublisher | undefined = undefined;
const prisma = withSecretPersistence(db.prisma, secrets, () => noCleanupJobs);
installSecurityEventStore(prisma);
installAuditEventStore(prisma);
try {
  const member = await runAsSystem("find a Space member for default plugins", async () => {
    const user = userId
      ? await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true } })
      : await prisma.user.findUnique({
          where: { email: (email ?? "").trim().toLowerCase() },
          select: { id: true, email: true },
        });
    if (!user) return null;
    const membership = await prisma.spaceMember.findFirst({
      where: { userId: user.id, spaceId },
      select: { id: true },
    });
    return membership ? user : null;
  });
  if (!member) {
    process.stderr.write("No such account, or it is not a member of that Space\n");
    process.exitCode = 1;
  } else {
    const actor = { userId: member.id, email: member.email, spaceId, isDeploymentOwner: false };
    const outcome = await runAsTenant(actor, () =>
      installDefaultPlugins(
        {
          prisma,
          secrets,
          pluginRepoFetcher: withListedServers(prisma, fetchGitHubRepo),
          remoteConnectors: undefined,
          env,
        },
        actor,
      ),
    );
    for (const source of outcome.installed) process.stdout.write(`Installed ${source}\n`);
    for (const source of outcome.skipped) process.stdout.write(`Already installed ${source}\n`);
    for (const source of outcome.failed) process.stderr.write(`Failed ${source} (see the log)\n`);
    if (outcome.failed.length) process.exitCode = 1;
  }
} finally {
  await secrets.close();
  await prisma.$disconnect();
  await db.pool.end();
}
