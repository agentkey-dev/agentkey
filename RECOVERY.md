# AgentKey recovery

Two independent things must survive loss of the Worker or the agent machine. Keep an encrypted D1 export and the vault keys that decrypt its records. A D1 restore alone cannot replace a lost Worker secret. Keep access to Cloudflare and the recovery identity independent of AgentKey.

## Prepare once

On a trusted offline machine use Node 24.12 or later and [age](https://age-encryption.org/). Generate a native identity on protected removable storage. Keep an independent second copy and test it. Only the public recipient printed by the first command is needed on the backup host.

```sh
umask 077
age-keygen -o "$OFFLINE/identity.txt"
age-keygen -y "$OFFLINE/identity.txt"
```

Set `RECIPIENT` to that public recipient and `ARCHIVE` to a protected directory outside the checkout. Use separate storage for the identity, the encrypted database, and the encrypted keys. Save the matching source revision and archive SHA-256 digests in an independent trusted record. The public recipient lets anyone create new archives.

From the repo root, pipe each existing Worker secret from its **independent** source into escrow. The command consumes one raw key on standard input and writes a new encrypted file. The examples use pre-opened private input streams on file descriptors 3 and 4. Never paste the value into a command or log. A Worker secret name alone is insufficient.

```sh
node scripts/recovery.mjs escrow "$RECIPIENT" "$ARCHIVE/legacy.age" <&3
node scripts/recovery.mjs escrow "$RECIPIENT" "$ARCHIVE/v2.age" <&4
```

`legacy.age` holds `ENCRYPTION_KEY`. `v2.age` holds `ENCRYPTION_KEY_V2`, which must be **32 random bytes encoded in canonical standard base64** (44 characters including the final `=`). Skip absent versions. Keep old keys until **all** retained backups and rollback versions that need them expire. Never replace a live key to resolve a missing copy.

## Back up and verify

For immediate rollback use [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) within the account's retention period. Check a current bookmark before changes with `cd app && npx wrangler d1 time-travel info agentkey-prod`. A bookmark still depends on Cloudflare access.

For routine independent backups use a snapshot. Both backup modes read the pinned DB binding in `app/wrangler.jsonc` and an existing `CLOUDFLARE_API_TOKEN`. They keep SQL in memory, test an import, and create a new age-encrypted SQL file. Use a fresh filename each time and monitor the job's exit status.

```sh
node scripts/recovery.mjs snapshot "$RECIPIENT" "$ARCHIVE/vault.sql.age"
```

This uses a schema preflight and one consistent read of all durable rows through [D1 query](https://developers.cloudflare.com/api/d1/methods/query/). It keeps the schemas but excludes the contents of the audit log, rate limits, human sessions and login tokens. Restoring a snapshot requires fresh dashboard sign-in. Recover recent audit data separately using Time Travel. The script compares the schema and per-table counts before publishing. A large query can delay concurrent requests. If [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) prevent a complete snapshot, arrange a full export.

For a **full** backup, including audit and session data, schedule a quiet window. [Cloudflare export](https://developers.cloudflare.com/api/d1/methods/export/) can interrupt queries and requires D1 Write. The local limit is 256 MiB of SQL.

```sh
node scripts/recovery.mjs backup "$RECIPIENT" "$ARCHIVE/vault.sql.age" --allow-d1-maintenance
```

On the offline machine compare the ciphertext hashes with the trusted record. Run the following against the backup with the matching code version. Omit a key flag only when no records need that version.

```sh
node scripts/recovery.mjs verify "$OFFLINE/identity.txt" "$ARCHIVE/vault.sql.age" \
  --legacy "$ARCHIVE/legacy.age" --v2 "$ARCHIVE/v2.age"
```

A successful check restores SQL to an in-memory SQLite database, checks foreign keys and integrity, then authenticates every populated vault field. Compare the legacy and v2 counts to your inventory. A zero count for a version means its key is unproven. Keep the last known-good copy if anything fails. This check cannot prove the export contains every original row.

## Recover service

1. Keep the affected deployment isolated. Preserve the current bookmark and check whether restoring a Worker version alone suffices.
2. For database loss, restore to a known-good point or use a fresh, isolated D1 target. For an independent [D1 import](https://developers.cloudflare.com/d1/best-practices/import-export-data/), decrypt the verified SQL with `age -d` only into a protected volatile filesystem on a trusted host. Use the provider's bulk import with the fresh target explicitly selected. Keep SQL, signed links and keys out of logs. Destroy temporary storage after import.
3. Restore required vault keys from their own archives via protected standard input to the matching Worker secrets. Use the matching vault mode. Mixed backups need both keys until the verified rotation completes. Recreate other bindings using [the production runbook](app/CLOUDFLARE_RUNBOOK.md). Verify before routing traffic. Reconcile revocations, permissions, sessions, key rotations and passkey counters since the restore point. An old database can resurrect old access.
4. Check the catalog, test a dedicated synthetic credential, and run `npm run smoke:production` after cutover. Keep the prior version available until the checks pass.

For a disposable drill after installing project dependencies, run `node --test scripts/recovery.test.mjs`. It applies the app migrations in local Miniflare D1 and exercises both backup modes, current and mixed key versions, encrypted round trips and failure cases with synthetic material. It never contacts production.
