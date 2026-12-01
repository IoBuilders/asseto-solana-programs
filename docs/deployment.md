# Deployment and upgrade authority — Reference

This page explains how to deploy the workspace's programs to a cluster yourself, which keys that involves, and who controls the deployed programs afterwards. The programs are meant to be self-deployed: whoever deploys them chooses the keys, and those keys decide who can change the code. Setting up the system once the programs are deployed (factory, asset classes, mints) is covered in [`factory.md`](factory.md) and [`deploy.md`](deploy.md), and who may call each instruction in [`roles.md`](roles.md).

Commands here were checked against the pinned toolchain's `--help` output (Anchor `1.0.2`, Solana CLI `3.1.14`, see `Anchor.toml`). They have not been run against a public cluster as part of writing this page: try the whole flow on devnet before relying on it.

1. [Keys involved](#keys-involved)
2. [Before you deploy](#before-you-deploy)
3. [Deploy the programs](#deploy-the-programs)
4. [After the deployment](#after-the-deployment)
5. [Governance of the deployed programs](#governance-of-the-deployed-programs)

---

## Keys involved

| Key | What it is for | Used when |
|---|---|---|
| **Program keypair** (one per program, `target/deploy/<name>-keypair.json`) | Its public key is the program ID | Only at the first deployment of that program |
| **Deployer / fee payer** | Signs and pays for the deployment transactions | Every deployment and upgrade |
| **Upgrade authority** | May replace the program's code (and transfer or give up this power) | Every upgrade; by default it is the deployer |

The accounts that operate the system once it is deployed (factory manager, asset class owner, mint deployer) are separate from these keys; see [`roles.md`](roles.md#factory-authorities-platform-level).

---

## Before you deploy

**Use your own program keypairs.** The keypairs under `target/deploy/` are committed to git so that program IDs stay stable during development, which means anyone who clones the repo has them. For a deployment on a public cluster, generate your own so the program IDs belong to you:

```bash
solana-keygen new --no-bip39-passphrase --outfile target/deploy/<name>-keypair.json --force
```

Repeat for each program, then update every place a program ID is written (see [`CLAUDE.md`](../CLAUDE.md#id-sharing-pattern)):

- `declare_id!` in each program's `src/lib.rs`. `anchor keys sync` rewrites these from the keypairs.
- `Anchor.toml`: the `[programs.<cluster>]` section for your cluster.
- `common/src/program_ids.rs`: the shared constants every program uses for cross-program PDAs.

Check that they agree:

```bash
anchor keys list
```

Keep the new keypairs somewhere safe; they are only needed again if you ever have to deploy that program ID from scratch.

**Build** with the pinned toolchain (see the README):

```bash
anchor build
```

---

## Deploy the programs

Each of the 20 programs is deployed as an **upgradeable** program. Set the cluster, the fee-paying wallet and the upgrade authority explicitly rather than relying on defaults:

```bash
anchor program deploy \
  --provider.cluster <cluster-or-rpc-url> \
  --provider.wallet <deployer-keypair.json> \
  --upgrade-authority <upgrade-authority-keypair.json>
```

- With no program path or name, Anchor deploys every program in the workspace (the repo's own `anchor test` script relies on this). To deploy one, pass `-p <program-name>`.
- Each program uses `target/deploy/<name>-keypair.json` as its program keypair unless you pass `--program-keypair`.
- Anchor also uploads the IDL; pass `--no-idl` to skip it.
- If `--upgrade-authority` is omitted, the upgrade authority is the deployer wallet.

Check the result for each program:

```bash
solana program show <PROGRAM_ID> --url <cluster-or-rpc-url>
```

The output shows the program's authority. It should be the key you intended.

---

## After the deployment

Deploying the programs creates no mints. The next steps are to initialize the factory, create an asset class and finalize a version, and then deploy mints: see [`factory.md`](factory.md), [`deploy.md`](deploy.md) and [`roles.md`](roles.md). The TypeScript helpers under `tests/program_helpers/` show how to build each instruction; the repo has no command-line client for them.

One step is time-sensitive: `factory::initialize` has no authority check and fixes the factory manager to whoever signs the first call, so run it right after deploying, with the intended manager (see [factory authorities](roles.md#factory-authorities-platform-level)).

---

## Governance of the deployed programs

### The upgrade authority

With the upgradeable loader, the **upgrade authority** of a program can replace its code at any time. Nothing in this workspace constrains it: no role, no pause flag, no functionality bit. It sits above every control in [`roles.md`](roles.md).

That matters more here than for an isolated program, because the programs trust each other through PDAs derived from their program IDs. Code deployed at a program ID can sign for every PDA derived from that ID. For example:

- `operations` owns the `permanent_delegate` and `permissioned_burn` PDAs of every mint, so its code decides who can force-transfer or burn any holder's tokens.
- `mint` owns the `mint_authority` PDA, so its code decides who can mint.
- `deactivate`, `freeze`, `transfer-control` and `hold` each own the `registry_writer` PDA that the hook accepts for its setters, so their code decides what they write into the compliance registry.
- `deploy` signs with the `asset_configuration` PDA when it initializes the hook's accounts.

Whoever holds the upgrade authority of a program therefore holds, in practice, all the authority that program has over every mint.

### Recommended setup: upgradeable programs

This guide assumes the programs stay **upgradeable**, so that fixes and new features can be rolled out. How many upgrade authorities to use is left open. The simplest arrangement is a **single upgrade authority for all 20 programs**, which is what the commands above set up. Splitting them (for example one per program or per group) uses the same commands once per program.

A common pattern is to deploy with an ordinary wallet that pays the fees, and hand the upgrade authority to a dedicated key or a multisig as soon as the deployment is verified. For a multisig, see [custody of authorities](roles.md#custody-of-authorities).

### Operating the upgrade authority

Upgrade one program with its rebuilt binary:

```bash
anchor program upgrade <PROGRAM_ID> \
  -p <program-name> \
  --provider.cluster <cluster-or-rpc-url> \
  --upgrade-authority <upgrade-authority-keypair.json>
```

Transfer the authority of one program to a new key:

```bash
anchor program set-upgrade-authority <PROGRAM_ID> \
  --provider.cluster <cluster-or-rpc-url> \
  --upgrade-authority <current-authority-keypair.json> \
  --new-upgrade-authority <NEW_AUTHORITY_PUBKEY> \
  --new-upgrade-authority-signer <new-authority-keypair.json>
```

The default (checked) mode requires both the current and the new authority to sign, which proves the new key is usable. If the new authority cannot sign directly, as with a multisig vault, pass `--skip-new-upgrade-authority-signer-check` instead of the signer: only the current authority signs, so double-check the public key.

Repeat for each program whose authority you are moving.

Making a program permanently immutable is possible (`--final`, on deploy or on `set-upgrade-authority`) but cannot be undone, and no fix can ever be shipped for it. It is not part of this guide's recommended setup.
