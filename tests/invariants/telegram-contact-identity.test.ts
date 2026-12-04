import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";

const testDbContainer = process.env.TEST_DB_CONTAINER;
if (!testDbContainer)
  throw new Error("TEST_DB_CONTAINER ausente no invariant de identidade Telegram");

const publishedPort = execFileSync("docker", ["port", testDbContainer, "5432/tcp"], {
  encoding: "utf8",
}).trim();
const port = Number(publishedPort.split(":").at(-1));
if (!Number.isInteger(port)) throw new Error("porta do PostgreSQL efêmero inválida");

const pool = new Pool({
  host: "127.0.0.1",
  port,
  user: "postgres",
  password: "postgres",
  database: "postgres",
  max: 16,
});

const orgIds = [randomUUID(), randomUUID()];
const [orgA, orgB] = orgIds;

beforeAll(async () => {
  for (const [index, id] of orgIds.entries()) {
    await pool.query(
      `insert into public.organizations (id, slug, legal_name, display_name)
       values ($1, $2, 'Telegram identity invariant', 'Telegram identity invariant')`,
      [id, `telegram-identity-${id}-${index}`],
    );
  }
});

afterAll(async () => {
  await pool.query("delete from public.organizations where id = any($1::uuid[])", [orgIds]);
  await pool.end();
});

describe("Telegram contact identity core contract", () => {
  it("converges concurrent deliveries by bot/user and scopes identity to organization", async () => {
    const identity = "telegram:777777:424242";
    // Run simultaneous SQL sessions: the database unique constraints, not an
    // application mutex, must converge retries onto one canonical contact.
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        pool.query<{ id: string }>(
          "select public.fn_upsert_telegram_contact($1::uuid, $2, $3)::text as id",
          [orgA, identity, "Synthetic Telegram user"],
        ),
      ),
    );
    const contactIds = results.map((result) => result.rows[0]?.id);
    expect(new Set(contactIds).size).toBe(1);

    const contactId = contactIds[0];
    const contact = await pool.query<{
      source: string;
      social_identity: string;
      wa_identity: string | null;
      phone_number: string | null;
    }>(
      `select source, social_identity, wa_identity, phone_number
         from public.contacts where organization_id=$1 and id=$2`,
      [orgA, contactId],
    );
    expect(contact.rows).toEqual([
      {
        source: "telegram",
        social_identity: identity,
        wa_identity: null,
        phone_number: null,
      },
    ]);

    const identityRows = await pool.query<{ count: string }>(
      `select count(*)::text as count from public.contact_identities
        where organization_id=$1 and canal='telegram' and identificador='777777:424242'
          and contact_id=$2`,
      [orgA, contactId],
    );
    expect(identityRows.rows[0]?.count).toBe("1");

    const otherOrg = await pool.query<{ id: string }>(
      "select public.fn_upsert_telegram_contact($1::uuid, $2, $3)::text as id",
      [orgB, identity, "Synthetic Telegram user"],
    );
    expect(otherOrg.rows[0]?.id).not.toBe(contactId);
  });

  it("moves Telegram aliases to the surviving contact during a merge", async () => {
    const survivorId = randomUUID();
    const mergedId = randomUUID();
    await pool.query(
      `insert into public.contacts (id, organization_id, display_name, source)
       values ($1, $3, 'Telegram survivor', 'telegram'),
              ($2, $3, 'Telegram merged', 'telegram')`,
      [survivorId, mergedId, orgA],
    );
    await pool.query(
      `insert into public.contact_identities (organization_id, contact_id, canal, identificador)
       values ($1, $2, 'telegram', '777777:111'),
              ($1, $3, 'telegram', '888888:222')`,
      [orgA, survivorId, mergedId],
    );

    await pool.query("select public.fn_mesclar_contatos($1::uuid, $2::uuid, $3::uuid[])", [
      orgA,
      survivorId,
      [mergedId],
    ]);

    const owners = await pool.query<{ contact_id: string }>(
      `select distinct contact_id::text from public.contact_identities
        where organization_id=$1 and canal='telegram'
          and identificador in ('777777:111', '888888:222')`,
      [orgA],
    );
    expect(owners.rows).toEqual([{ contact_id: survivorId }]);
  });
});
