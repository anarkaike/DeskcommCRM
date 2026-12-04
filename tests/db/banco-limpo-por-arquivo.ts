/**
 * setupFile da suíte de invariantes: recria o banco `postgres` a partir do
 * MOLDE (`$TEST_DB_TEMPLATE`, criado uma vez por scripts/test-db.sh com o
 * baseline aplicado) antes de CADA arquivo de tests/invariants.
 *
 * ## Por que existe
 *
 * Os 100 arquivos falam com o MESMO Postgres efêmero e não limpam nada. Como as
 * fixtures são UUIDs fixos escritos à mão, arquivos diferentes acabam gravando
 * identidades diferentes no mesmo id — e todo insert é `on conflict do nothing`,
 * que transforma a colisão em silêncio, não em erro. Dois casos medidos na
 * issue #207, ambos reais no HEAD:
 *
 *   - `human-cases` cria a channel_session `cccccccc-0000-…-0003` como `waha`;
 *     `agent-send-template-turn` "cria" a MESMA id como `meta_cloud`. Quem
 *     chega depois não cria nada e não reclama. Se `human-cases` vier antes, o
 *     provider fica `waha`, a tool `send_template` some do run e 4 asserções
 *     caem — dizendo "o template não saiu" quando o produto está certo.
 *   - `gov-1b-team-manager-read` e `gov-6-assignee-kind` criam orgs com ids
 *     DIFERENTES e o MESMO slug `gov-inv-b`. A segunda colide no unique de slug,
 *     é engolida pelo `on conflict`, e o `user_organizations` seguinte estoura
 *     na FK. Qualquer um dos dois pode ser o perdedor — depende da ordem.
 *
 * Com a ordem default do sequencer o resultado é estável por acidente; sob
 * `--sequence.shuffle.files` era vermelho em 3 de 4 seeds. Um gate que sorteia
 * não prova o isolamento multi-tenant que ele carrega.
 *
 * ## Por que aqui e não dentro dos arquivos
 *
 * `tests/invariants/**` é suíte compartilhada: editar um invariante é manutenção
 * normal de teste (o congelamento do eval do épico foi aposentado), mas renomear
 * as fixtures dos dois pares acima resolveria ESTAS duas colisões e deixaria a
 * classe intacta — a próxima entra do mesmo jeito. Isolar o estado é o conserto
 * por classe, e não depende de nenhum arquivo de invariante mudar.
 *
 * ## Custo
 *
 * `create database … template` é cópia de arquivo: ~0,3s por arquivo de teste.
 * Medido na suíte inteira: 126s → 137s (+9%).
 *
 * DROP/CREATE DATABASE não rodam dentro de bloco de transação — daí o `-f -`
 * (psql manda statement a statement, autocommit) em vez de `-c "a; b"` (que o
 * psql embrulharia numa transação só). É seguro porque a config tem
 * `fileParallelism: false`: um arquivo por vez, dono único do ponteiro.
 */
import { execFileSync } from "node:child_process";

const container = process.env.TEST_DB_CONTAINER;
const template = process.env.TEST_DB_TEMPLATE;
const database = process.env.TEST_DB_DATABASE ?? "postgres";
const templateUmaAplicacao = process.env.TEST_DB_TEMPLATE_UMA_APLICACAO;
const reuseRequested = process.env.TEST_DB_REUSE_CONTAINER;
const reuseMode = Boolean(reuseRequested);

if (!reuseMode && container === "supabase_db_deskcomm-crm") {
  throw new Error(
    "TEST_DB_CONTAINER é o banco reutilizado, mas TEST_DB_REUSE_CONTAINER está ausente; " +
      "nenhum SQL foi executado.",
  );
}

if (!container || !template || !/^[a-z][a-z0-9_]{0,62}$/.test(database)) {
  throw new Error(
    "TEST_DB_CONTAINER/TEST_DB_TEMPLATE ausentes — a suíte de invariantes roda por " +
      "`pnpm test:db` (scripts/test-db.sh), que sobe o Postgres efêmero e aplica o baseline no molde.",
  );
}

if (reuseMode) {
  const databaseMatch = /^codex_tg_test_[a-z0-9_]{1,35}_([0-9]{1,7})$/.exec(database);
  const pid = databaseMatch?.[1];
  if (reuseRequested !== "supabase_db_deskcomm-crm") {
    throw new Error(
      "TEST_DB_REUSE_CONTAINER ativo: o único valor permitido é " +
        "supabase_db_deskcomm-crm; nenhum SQL foi executado.",
    );
  }
  if (container !== "supabase_db_deskcomm-crm") {
    throw new Error(
      "TEST_DB_REUSE_CONTAINER ativo: TEST_DB_CONTAINER deve ser exatamente " +
        "supabase_db_deskcomm-crm; nenhum SQL foi executado.",
    );
  }
  if (!pid) {
    throw new Error(
      "TEST_DB_REUSE_CONTAINER ativo: TEST_DB_DATABASE deve seguir " +
        "codex_tg_test_<sufixo de 1 a 35 caracteres>_<PID de até 7 dígitos>; nenhum SQL foi executado.",
    );
  }
  if (template !== `codex_tg_template_${pid}`) {
    throw new Error(
      `TEST_DB_REUSE_CONTAINER ativo: TEST_DB_TEMPLATE deve ser codex_tg_template_${pid}; nenhum SQL foi executado.`,
    );
  }
  if (templateUmaAplicacao !== `codex_tg_template_once_${pid}`) {
    throw new Error(
      `TEST_DB_REUSE_CONTAINER ativo: TEST_DB_TEMPLATE_UMA_APLICACAO deve ser codex_tg_template_once_${pid}; nenhum SQL foi executado.`,
    );
  }
}

const script =
  reuseMode
    ? `alter database ${template} with allow_connections false;\n` +
      `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${template}' and pid <> pg_backend_pid();\n` +
      `drop database if exists ${database} with (force);\n` +
      `create database ${database} template ${template};\n` +
      `alter database ${template} with allow_connections true;\n`
    : `drop database if exists ${database} with (force);\ncreate database ${database} template ${template};\n`;

try {
  execFileSync(
    "docker",
    [
      "exec",
      "-i",
      container,
      "psql",
      "-U",
      "postgres",
      "-d",
      "template1",
      "-qtA",
      "-v",
      "ON_ERROR_STOP=1",
      "-f",
      "-",
    ],
    { input: script, encoding: "utf8" },
  );
} catch (error) {
  if (reuseMode) {
    try {
      execFileSync(
        "docker",
        [
          "exec",
          container,
          "psql",
          "-U",
          "postgres",
          "-d",
          "template1",
          "-q",
          "-c",
          `alter database ${template} with allow_connections true`,
        ],
        { encoding: "utf8" },
      );
    } catch {
      // The outer test harness owns cleanup of this exact temporary template.
    }
  }
  throw error;
}

// Marcador lido por tests/invariants/harness-isola-por-arquivo.test.ts. Sem ele
// aquele invariante não teria como distinguir "recebi um banco limpo porque o
// reset rodou" de "recebi um banco limpo porque calhei de ser o primeiro
// arquivo da rodada" — e passaria verde justamente na regressão que ele existe
// para pegar (o setupFile sumir da config).
process.env.DESKCOMM_INVARIANTS_DB_RESET = "1";
