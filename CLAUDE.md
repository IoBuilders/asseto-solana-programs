# Asseto Solana Programs — Project Context

## Purpose

Modular multi-program Anchor workspace extending Token-2022 for compliant token issuance. Each extension is governed by a dedicated program owning a PDA authority for it.

---

## Code Comments

`docs/*.md` (and this file) are the source of truth for *what* a program or instruction does and *why* its accounts are shaped the way they are. Code comments are for the *why*, not the *what* — this applies to every edit in this repo, not just when a skill below is invoked.

- **Don't** add a comment that restates the identifier/type/seeds already visible at the point of use — e.g. `/// The Token-2022 mint.` above `pub mint: UncheckedAccount<'info>`, or a function-level `///` doc that repeats what `docs/<program>.md` already says about that instruction. If you're about to write a comment, ask whether a reader could get the same information by reading the code one line further — if yes, don't write it.
- **Do** keep a comment when it encodes something the compiler won't enforce and the docs don't already state at the point of use — a load-bearing invariant (e.g. account ordering the transfer hook depends on), a non-obvious arithmetic/padding/alignment rationale, or a workaround for a specific runtime constraint (BPF stack/heap limits, etc.).
- **Always** keep the `/// CHECK:` comment on every `UncheckedAccount` field explaining how its safety is established (seeds constraint, runtime check, Token-2022 CPI, etc.) — this is Anchor's own convention, not something to prune.
- Section-marker comments inside a handler body (`// ── Auth checks ──`) are fine to keep or drop at your judgement — they're navigational, not explanatory duplication.
- Before trimming an existing comment, check whether the information it carries is already in `docs/<program>.md`; if not, add it there first, then delete the code comment. Every instruction's doc section should open with a plain-language sentence describing what it does — not jump straight to a parameter/account table — even if that sentence doesn't exist yet and you have to add it.

See `.claude/skills/add-new-instruction/SKILL.md` §5/§9 for the fuller reference (account-struct conventions and worked examples) when actively adding a new instruction.

---

## Rust / Anchor Conventions

- **Never deserialize an account via `T::try_deserialize`/`try_deserialize_unchecked` directly** to turn a raw `AccountInfo`/`UncheckedAccount` into a typed struct. Always go through `Account::<T>::try_from(&account_info)` (or `AccountLoader::<T>::try_from` for zero-copy types). `try_deserialize` only checks the account's 8-byte discriminator; `try_from` checks that *and* that `info.owner == T::owner()` (plus the not-initialized case) before ever calling `try_deserialize`. Skipping `try_from` is the classic Solana "missing owner check" vulnerability — an attacker-controlled account with fabricated bytes matching the discriminator would deserialize and be trusted as if it were the real PDA. See `docs/common.md`'s "Working with `AccountInfo` parameters" section for the full writeup, including the related lifetime requirement `try_from` imposes on its input.

---

## Development Commands

Toolchain versions are pinned (`rust-toolchain.toml`, `Anchor.toml` `[toolchain]`) — Rust `1.89.0`, Solana CLI `3.1.14`, Anchor CLI `1.0.2`, Surfpool `1.3.0` (local validator), Node `24.16`.

```bash
# Build every program in the workspace, regenerate IDLs/types under target/
anchor build

# Rust unit tests
cargo test

# Full TypeScript integration suite (boots a local Surfpool validator per Anchor.toml [surfpool])
anchor test

# Single suite — TEST_FILE = filename under tests/ without .ts (requires a prior `anchor build`)
TEST_FILE=<name> anchor test --skip-build

# Single test by name within a suite — GREP = substring of the "describe + it" title
TEST_FILE=<name> GREP="<partial test name>" anchor test --skip-build

# TS/JS lint
npm run lint       # check
npm run lint:fix   # write
```

Program IDs stay stable across builds via committed keypairs (`target/deploy/*-keypair.json`). Each program's `declare_id!` must match its keypair — verify with `anchor keys list`, fix drift with `anchor keys sync`.

A funded local wallet is required once for tests: `solana-keygen new --no-bip39-passphrase --force -o test-wallet.json` (path referenced by `Anchor.toml` as the provider wallet).

---

## Skills

This project ships task recipes in `.claude/skills/`. **Before starting any task that matches one of these — list the folder and read the matching `SKILL.md` first**, even if the session was launched from a parent directory and Claude Code didn't auto-load them.

| Skill | Use when |
|---|---|
| [`add-new-program`](.claude/skills/add-new-program/SKILL.md) | Adding a new program (crate scaffold, Anchor.toml + program-id keypair, constants, CPI wiring, docs). |
| [`add-new-instruction`](.claude/skills/add-new-instruction/SKILL.md) | Adding a new instruction to an existing program. |
| [`write-tests`](.claude/skills/write-tests/SKILL.md) | Writing or updating the `.ts` test file for a program. |

---

## Code Structure

```
asseto-solana-programs/
├── Anchor.toml               — program IDs (localnet) + test runner config
├── Cargo.toml                — workspace root (glob: programs/*)
├── programs/
│   ├── common/               — shared library: no program ID, no entrypoint
│   ├── deploy/               — deploys mints; records the asset-class config/version ids in `asset_configuration_pda` (only for an existing, `Finalized` `factory` `AssetClassVersion`); creates the hook's metalist + `MintCompliance` (one CPI to `transfer-hook::initialize_extra_account_meta_list`, copying the version's `TRANSFER_HOOK_EXECUTE` bit); bootstraps the deployer's `ROLE_ADMIN` via a CPI to `access-control::initialize`
│   ├── mint/                 — controls token minting; `mint` (single destination, snapshot-integrated) + `batch_mint` (multiple destinations via `remaining_accounts`, not snapshot-integrated). Both enforce the `cap` supply cap before issuing
│   ├── metadata-update/      — controls metadata updates
│   ├── freeze/               — management freeze/unfreeze (full + partial). No state of its own: both sides live in the hook's `AccountCompliance` (`fully_frozen`, `frozen_balance`), written via a CPI to `transfer-hook::set_freeze` signed by its `registry_writer` PDA and read through `transfer_hook::compliance::freeze_status`; enforced read-side by `transfer-hook::execute`, no Token-2022 CPI
│   ├── operations/           — permanent-delegate operations: burn (`burn` + `batch_burn`, co-signed by the `permissioned_burn` PDA), force-transfer (`controller_transfer`) + `hold_transfer` (auxiliary, CPI-only from `hold`)
│   ├── pause/                — pause/unpause the mint
│   ├── deactivate/           — permanently deactivate the mint: sets the hook's `MintCompliance.deactivated` via a CPI to `transfer-hook::set_deactivated` signed by its `registry_writer` PDA. No state of its own; the flag is read by `require_active` everywhere and by `execute`
│   ├── transfer-control/     — control list (`Whitelist` / `Blacklist` mode, fixed at `initialize`). No state of its own: the mode is `MintCompliance.transfer_mode` and membership is `AccountCompliance.in_control_list`, written via CPIs to `transfer-hook::set_transfer_mode` / `set_in_control_list` signed by its `registry_writer` PDA; enforced by `transfer_hook::compliance::verify_transfer_control_mode`
│   ├── transfer/             — a single instruction, `batch_transfer` (one source holder → N destinations via `remaining_accounts`, 2 accounts per leg); the singular path has no instruction here at all — the client submits Token-2022's own `transfer_checked` with the hook's accounts appended. No compliance logic: it only forwards the hook block per leg
│   ├── transfer-hook/        — SPL Transfer Hook; read-only gate holding the whole compliance suite (deactivation, transfer-mode/control list, frozen account, post-debit cover of the partial-freeze **and** hold liens) + `TRANSFER_HOOK_EXECUTE` functionality check (read from its own `MintCompliance` copy, not the asset-class version). No introspection, no sysvar; bypasses every check when the authority is the `permanent_delegate` PDA. `execute` writes nothing; the auxiliary setters (`initialize_extra_account_meta_list` from `deploy_mint`, `set_deactivated` from `deactivate`, `set_freeze` from `freeze`, `set_transfer_mode` / `set_in_control_list` from `transfer-control`, `set_held_amount` from `hold`) are CPI-only, each accepting a single caller
│   ├── snapshot/             — snapshot counter + one immutable Merkle-root PDA per snapshot (`take_snapshot(merkle_root)`)
│   ├── bond/                 — typed PDA exposing on-chain-readable bond terms (interest rate, par value, min denomination, issuance date, day-count)
│   ├── coupon/               — coupon issuance: increments coupon counter + CPIs `take_snapshot` + records `(snapshot_id, payment_date)` per coupon
│   ├── treasury/             — coupon payouts: stores per-mint payment-token config + `pay_coupon` (Merkle-proves the holder wallet's snapshot balance, requires the destination to be owned by that wallet, pins the coupon's payment mint + economic terms in `coupon_distribution` on its first payment, then transfer_checked from treasury TA, signed by `treasury_authority` PDA)
│   ├── factory/              — singleton config PDA: `initialize` (records manager + pause flag) + two-step manager handover (`nominate_manager` → `accept_nomination` / `cancel_nomination`); per-`config_id` asset classes via `create_asset_class` + two-step asset-class owner handover (`nominate_asset_class_owner` → `accept_asset_class_ownership` / `cancel_asset_class_ownership`); multi-step asset-class version deploy (`init_asset_class_version` → `enable_asset_class_version_functionalities` / `disable_asset_class_version_functionalities` → `finalize_asset_class_version`) storing a large functionality bit-mask
│   ├── cap/                  — supply cap: `set_max_supply` records a per-mint maximum supply PDA + exports `require_within_max_supply` (linked-in check, no CPI) that `mint`/`batch_mint` call before issuing
│   ├── access-control/       — per-mint role bit-mask: `initialize` (auxiliary, CPI-only from `deploy`) bootstraps the deployer's `Roles` PDA with `ROLE_ADMIN`; `grant_roles` / `revoke_roles` set/clear role bits for an `(mint, account)` pair; grant/revoke are admin-gated (signer must hold `ROLE_ADMIN`) + functionality-gated, only while not paused / not deactivated
│   ├── document/             — ERC-1643 document management: `set_document` upserts a `["document", mint, name]` PDA (URI + integrity hash), resizing it to fit the `uri` on every call; `remove_document` closes it, refunding rent to the signer
│   ├── nominal-value/        — nominal value of an asset: one `NominalValue` PDA per mint (currency, decimals, UNIT/TOTAL publish type, current `u128` value + `i64` effective datetime); `initialize_nominal_value` (`ROLE_ADMIN`) + `publish_nominal_value` (new, strictly-later, past period) / `republish_nominal_value` (correct the current period) (`ROLE_NOMINAL_VALUE`). History lives in events only
│   └── hold/                 — ERC-1996 holds, modelled as a **lien** (tokens never move on creation): the held amount per `(mint, token_account)` is the hook's `AccountCompliance.held_amount`, written via a CPI to `transfer-hook::set_held_amount` signed by its `registry_writer` PDA and subtracted by `transfer-hook::execute`; `hold_position` keeps only the per-account hold numbering; `create_hold` (holder) + `controller_create_hold` (Management, `ROLE_CONTROLLER`, imposes a hold on someone else's position) + `execute_hold` / `release_hold` (escrow/notary only) + `reclaim_hold` (permissionless after expiry). Only `execute_hold` moves tokens, via a CPI to `operations::hold_transfer`. The two creation paths share `record_new_hold` in `hold::creation`. All five share the single `HOLD_CREATE_HOLD` functionality bit (the whole capability, as in EVM); pause/deactivation gate only creation and execution
└── tests/                    — one .ts file per program
```

Each program:
```
programs/<name>/src/
├── lib.rs           — declare_id!, mod declarations, #[program] impl, pub use common::program_ids::*
├── errors.rs        — #[error_code] enum (if needed)
├── state.rs / state/ — on-chain account structs (if needed)
└── instructions/
    ├── mod.rs
    └── <instruction>.rs
```

No program has a `constants.rs`: program IDs all come from `common::program_ids`. (`transfer-hook` used to keep one for the instruction discriminators its introspection check compared against; that check is gone.)

**`common`**: shared library crate (no program ID, no entrypoint). All cross-program shared logic lives here:
- `program_ids` — all program IDs as `Pubkey` constants (`DEPLOY_PROGRAM_ID`, `MINT_PROGRAM_ID`, …), plus `ACCESS_CONTROL_EVENT_AUTHORITY` (precomputed so `deploy_mint` checks it by `address`, with no bump search; a unit test re-derives it). Re-exported at each program's crate root via `pub use common::program_ids::*;`. Instructions reference them with `use common::program_ids as constants;`.
- `state::AssetConfiguration` — struct for the `asset_configuration_pda` created by `deploy`; defined here so downstream programs avoid importing `deploy`. Uses `#[derive(AnchorSerialize, AnchorDeserialize)]` (not `#[account]`, which requires `declare_id!`). `deploy` defines its own `#[account] AssetConfiguration` wrapping the same fields for `Account<AssetConfiguration>` usage.
- `require_not_paused()` — parses the `PausableConfig` extension of the mint and errors if paused.
- `functionalities` — flat append-only `u16` ids, one per instruction across the whole workspace (`BOND_UPDATE_BOND_TERMS = 0` … `NOMINAL_VALUE_REPUBLISH = 29`), excluding `factory` itself. A unit test asserts ids are sequential from 0.
- `require_functionality()` — checks a `factory` `AssetClassVersion`'s mask has a given functionality bit set; takes a `Ref<AssetClassVersion>` from the caller's `AccountLoader<common::state::AssetClassVersion>` (zero-copy typed load) and reads `.mask` via `bitmask::is_set`; errors `AssetClassVersionNotFinalized` if the version isn't sealed `Ready`, `FunctionalityNotSupportedError` if the bit is unset, `FunctionalityOutOfBounds` if the functionality id exceeds the mask.
- `bitmask` — generic `[u8; N]` bit-mask primitives (`set_bits` / `clear_bits` / `is_set`) reused by every program with a bit-mask (`factory` functionalities, `access-control` roles, `require_functionality`). Bounds are derived from the mask slice length; only the shared `MASK_CHUNK_BITS = 8` lives here — per-domain capacities (`FUNCTIONALITIES_BITS_MASK`, `ROLES_BITS_MASK`) stay with their structs.
- `roles` — flat append-only `u16` role ids (`ROLE_ADMIN = 0` … `ROLE_NOMINAL_VALUE = 12`) + `ROLES_MASK_OFFSET`; mirror of `functionalities` for `access-control`. Beyond `access-control`'s own `ROLE_ADMIN` gating, management instructions in other programs are role-gated too (`pause`/`unpause` → `ROLE_PAUSER`; `freeze` management → `ROLE_FREEZE_MANAGER`; `metadata-update` → `ROLE_CUSTOM_DATA_MANAGER`; `cap::set_max_supply` → `ROLE_CAP`; `nominal-value` publish/republish → `ROLE_NOMINAL_VALUE` (initialize → `ROLE_ADMIN`); `operations::controller_transfer` and `hold::controller_create_hold` → `ROLE_CONTROLLER`; the rest — `ROLE_ISSUER`, `ROLE_TREASURER`, `ROLE_CORPORATE_ACTION`, `ROLE_CONTROL_LIST`, `ROLE_DEACTIVATE`, `ROLE_DOCUMENT_MANAGER` — are mapped in [`docs/roles.md`](docs/roles.md)). A unit test asserts ids are sequential from 0.
- `require_role()` — checks an `access-control` `Roles` PDA has a given role bit; takes a `Ref<Roles>` from the caller's `AccountLoader<common::state::Roles>` (zero-copy typed load, same as `require_functionality`) and reads `.mask` via `bitmask::is_set`; errors `MissingRole` if the bit is unset, `RoleOutOfBounds` if the role id exceeds the mask. `common::state::Roles` is a field-for-field mirror of `access-control::state::Roles` (discriminator + size guarded by compile-time asserts in `access-control`), so `common` can load it without a circular dep. Note: an absent PDA now fails at account resolution (`AccountOwnedByWrongProgram`), not with `MissingRole`.
- `merkle` — Merkle-proof verification for snapshot balances. `verify_balance_proof(proof, root, account, balance) -> bool` folds a **sorted-pair** (commutative) proof up from `leaf_hash = keccak(account || balance.to_le_bytes())` and checks it equals `root`; `LeafData { account, amount }` + `leaf_hash()` help build leaves. Only leaf existence is proven, not position. Uses `solana-keccak-hasher` (syscall on the `solana` target; `sha3` feature gives a host impl for unit tests). Consumed by `treasury::pay_coupon` to validate a holder's balance against a snapshot's Merkle root.

**`transfer-hook` as a library**: besides being a program, the hook crate is where the whole compliance registry lives, and every program that reads it depends on it with `features = ["cpi"]` (plus `"transfer-hook/idl-build"` in its `idl-build` feature when an `Accounts` struct uses a hook type). The hook depends only on `common`, never on a reader or writer, so this cannot create a cycle. See [`docs/transfer-hook.md`](docs/transfer-hook.md#using-the-registry-from-another-program).
- `state::MintCompliance` / `AccountCompliance` (+ `COMPLIANCE_LAYOUT_VERSION`, `TRANSFER_MODE_*`) — the registry records, defined once (no `common` mirror), loaded by readers as `AccountLoader<'info, transfer_hook::state::MintCompliance>` with `seeds::program = TRANSFER_HOOK_PROGRAM_ID`.
- `compliance::require_active()` — checks the `deactivated` flag of the hook's `MintCompliance` (the single deactivation source of truth); takes a `Ref<MintCompliance>` from the caller's loader, same convention as `common::require_role`.
- `compliance::account_compliance()` (+ `AccountCompliance::total_locked()`) / `freeze_status()` / `require_locked_balance_covered()` / `require_hold_covered()` — read the freeze sides and the hold lien from `AccountCompliance` in one load (absent = all clear; loaded with `AccountLoader::try_from`) and compare a token balance against the liens; used by `execute`, `hold`, `freeze` and `operations` (burn / `controller_transfer`).
- `compliance::verify_transfer_control_mode()` / `in_control_list()` / `verify_account_compliance_pda()` — enforce `MintCompliance.transfer_mode` against accounts' `AccountCompliance.in_control_list` (absent record = not listed), and re-derive an `account_compliance_pda` arriving via `remaining_accounts`. Used by `execute`, `mint`/`batch_mint`, `hold::execute_hold`, `freeze`'s batches and `operations::batch_burn`.
- `hook_accounts::HookAccounts` — the 5 accounts every `transfer_checked` on an Asseto mint must append so Token-2022 can resolve and invoke the hook, in wire order, plus `append_metas` / `append_infos`. The field order **is** the metalist order; compile-time checks tie its size to the metalist (see `docs/transfer-hook.md`). Used by `transfer::batch_transfer`, `operations::controller_transfer`, `operations::hold_transfer`.
- The readers raise `common::CommonError` variants (`Deactivated`, `AccountFrozen`, `InsufficientUnfrozenBalance`, `NotWhitelisted`, `Blacklisted`, `AccountCompliancePdaMismatch`, `InsufficientSpendableBalance`), kept in `common` so error codes do not change for clients; the seeds stay in `common::pda_seeds`.

---

## Program IDs

| Program | ID |
|---|---|
| `deploy` | `HCe5Um7ThFBzDSyn256EPQvyr6jy6E66ydzZ5hMta3Tq` |
| `mint` | `BgVv7zYbf3L4ECwaeNoNqD6unKWvQtgTwRJ2Dma7iSHQ` |
| `metadata-update` | `iShebeGRBZYSBMQYGAg8DbLnbaW2eDvX1Zt8EG9G1ZV` |
| `freeze` | `8L1kqDvAYC9dQXNNNnZbABtRbHGjzoxSgAPzbQZmwmSd` |
| `operations` | `BHDyg8PeUyVBpmkcjYLdnt3VCmYf4wp8Xeu6TXREiLKp` |
| `pause` | `5j3F89fmVVusjwy9z3Rv5wLaVj4ovhwctQ7TRBsxNghq` |
| `deactivate` | `H2iRjVVKsKQMAnJKqiTfW2LGvT1G9tDqQ81DzRjxfX7V` |
| `transfer-control` | `3h92PdZJB7TuCzp6iPDtrJm2k8V7fn5ETYNwCYiYy9Eo` |
| `transfer` | `Fa5VLqopKp6cokXJreYeNNmUG8F9AaE4CUBnGQvtdq7Q` |
| `transfer-hook` | `2qjsucJfrjP93FCwnYjc9EjYzYS8u31eWHhQo1jR9pcg` |
| `snapshot` | `hgUtrpstViwxutrkoVXwQh3GQC18wHAmuAvYFTNiV2M` |
| `bond` | `8opYXiWzWBrUEr5vtcvaX1ybzYaMKrndxkW1U9Patk46` |
| `coupon` | `CGQMgamBMtJ97CCMwVD9v5vAYVzFsXLy8beN8Ej6t3FK` |
| `treasury` | `G71RRNtr2PLZ9Tbmp9CKnxghf3aMoasUwLGPb2u7BytA` |
| `factory` | `FEY9E77nH7R1gLGNxkhYKchJpB6MgpMrWMhkNXrNhzR5` |
| `access-control` | `GpyjQqBWux3JYqxKCXFrDbWZmhFWBJWVaVivkBW2DL2w` |
| `cap` | `64THHYmfoHeWxbZQYq8yRsQJYydfd7yPa6MzNgebiJLm` |
| `document` | `DzYjHw2JUBT8RdNqT8P5soRxJhmL6obibRUs5sMJ2Khi` |
| `hold` | `J8iq5Qz8tXLswZBbUFHuJukf3jpwEXLGVpvFoPZb2qY3` |
| `nominal-value` | `DJSxxL9WJkag9gCifqQs5EBD4uow9beP8CyDaZDj2rLL` |

### ID sharing pattern

All program IDs are defined once in `common/src/program_ids.rs` using the `pubkey!()` macro. Each program re-exports them at the crate root in `lib.rs`:

```rust
pub use common::program_ids::*;
```

Instructions reference IDs via:

```rust
use common::program_ids as constants;
// …
seeds::program = constants::FREEZE_PROGRAM_ID,
```

**When a program ID changes:** it's a literal in three places — update all of them: `declare_id!` in the program's own `src/lib.rs`, the workspace `Anchor.toml`, and the constant in `common/src/program_ids.rs`.

---

## Instruction Categories

Every program exposes instructions in one of three categories:

| Category | Caller | Auth check |
|---|---|---|
| **Management** | Any authority holding the relevant role | `require_role()` against the caller's own `access-control` `Roles` PDA + optional `require_not_paused()` / `require_active()` |
| **Operational** | Token holders / participants | Program-specific access controls |
| **Auxiliary** | Other programs via CPI only | Requires a specific known PDA as `Signer` (only the authorized program can produce it via `invoke_signed`) |

Auxiliary instructions cannot be called by any external wallet. `take_snapshot` in `snapshot` accepts only one caller: `coupon_authority` (coupon) — every snapshot is anchored to a coupon. `initialize` in `access-control` accepts only one caller: the `temp_mint_authority` PDA (deploy) — the admin bootstrap runs exactly once, during `deploy_mint`. `hold_transfer` in `operations` accepts only one caller: the `hold_authority` PDA (hold) — it is the permanent delegate's signing path for a hold execution and runs **no** compliance checks of its own, because `hold::execute_hold` has already run them. `set_deactivated` / `set_freeze` / `set_transfer_mode` + `set_in_control_list` / `set_held_amount` in `transfer-hook` each accept only one caller: the `["registry_writer"]` PDA of `deactivate` / `freeze` / `transfer-control` / `hold` respectively — the compliance-registry pattern (ADR option C), where each capability program writes only its own fields of the hook's records.

---

## PDA Seed Reference

| Seeds | Owner | Purpose |
|---|---|---|
| `["asset_configuration", mint]` | `deploy` | Stores the asset-class PDA seed (`asset_class_config_id`, `asset_class_version_id`) + bump; type `common::state::AssetConfiguration` |
| `["mint", deployer, salt]` | `deploy` | The Token-2022 mint itself — a PDA created by `deploy_mint`; `salt` is 32 opaque bytes chosen by the consumer (our backend: `sha256(asset_id)`); owned by Token-2022 |
| `["temp_mint_authority", mint]` | `deploy` | Ephemeral signing key during `deploy_mint` only |
| `["mint_authority", mint]` | `mint` | Token-2022 mint authority |
| `["metadata_update_authority", mint]` | `metadata-update` | Token-2022 metadata update authority |
| `["permanent_delegate", mint]` | `operations` | Token-2022 PermanentDelegate authority |
| `["permissioned_burn", mint]` | `operations` | Token-2022 PermissionedBurn authority; co-signs every burn alongside `permanent_delegate` |
| `["pausable_authority", mint]` | `pause` | Token-2022 Pausable authority |
| `["registry_writer"]` | `deactivate`, `freeze`, `transfer-control`, `hold` | Empty PDA, one per program; signs that program's hook setter CPI (`set_deactivated` / `set_freeze` / `set_transfer_mode` + `set_in_control_list` / `set_held_amount`) — the only writer the hook accepts for those fields |
| `["transfer_hook_authority", mint]` | `transfer-hook` | Token-2022 TransferHook extension authority (set on the mint by `deploy_mint`); not passed to `execute` and never used as a signer |
| `["extra-account-metas", mint]` | `transfer-hook` | SPL ExtraAccountMetaList for the hook |
| `["mint_compliance", mint]` | `transfer-hook` | Zero-copy `MintCompliance` — the per-mint part of the compliance registry (ADR option C): `deactivated`, `transfer_mode`, `transfer_hook_execute_enabled` (copy of the version's `TRANSFER_HOOK_EXECUTE` bit), `_reserved`. Append-only layout, `mint` at offset 8. Defined only in `transfer_hook::state`; other programs load it through `transfer_hook::compliance`. Created by `deploy_mint` via `initialize_extra_account_meta_list`; `deactivated` set by `deactivate` via `set_deactivated` and read by `require_active` in every program (single deactivation source of truth); `execute` reads `deactivated` and `transfer_hook_execute_enabled` and `transfer_mode` (set once by `transfer-control::initialize` via `set_transfer_mode`) |
| `["account_compliance", mint, token_account]` | `transfer-hook` | Zero-copy `AccountCompliance` — the per-account part of the registry: `in_control_list`, `fully_frozen`, `frozen_balance`, `held_amount`, `_reserved`. Membership is the `in_control_list` flag, **not** whether the record exists. Defined only in `transfer_hook::state`; other programs load it through `transfer_hook::compliance`. Created (`init_if_needed`) by whichever setter writes it first — `freeze` via `set_freeze`, `transfer-control` via `set_in_control_list`, `hold` via `set_held_amount` — and never closed; `in_control_list` written by `transfer-control` and read by `execute`, `mint` and `hold` (via `transfer_hook::compliance::verify_transfer_control_mode`); `fully_frozen` / `frozen_balance` written by `freeze` and read by `execute`, `hold` and `freeze` (via `transfer_hook::compliance::account_compliance` / `freeze_status`); `held_amount` written by `hold` (create / execute / release / reclaim) and read by `execute`, `hold` and `operations`' burn / `controller_transfer` (via `transfer_hook::compliance::account_compliance` / `require_hold_covered`) |
| `["snapshot_counter", mint]` | `snapshot` | Id of the **next** snapshot for the mint (0-based; after N snapshots `count == N`). Created by `take_snapshot` |
| `["snapshot_merkle_root", mint, snapshot_id]` | `snapshot` | Immutable `SnapshotMerkleRoot` (32-byte Merkle root of `(holder_wallet, balance)` leaves — one per wallet, balances summed over its bond token accounts) — one per snapshot, created by `take_snapshot` |
| `["bond_terms", mint]` | `bond` | Typed `BondTerms` PDA (interest rate, par value, min denomination, issuance date, day-count) |
| `["coupon_authority", mint]` | `coupon` | Signing key for the `take_snapshot` CPI |
| `["coupon_counter", mint]` | `coupon` | `CouponCounter` PDA — strictly-increasing coupon id per mint |
| `["coupon", mint, coupon_id]` | `coupon` | Per-coupon record: snapshot id at issuance + payment date |
| `["treasury_config", mint]` | `treasury` | Stores the *payment* mint pubkey + cached decimals that the **next** coupon distribution will pin; freely updatable by `set_payment_token` |
| `["treasury_authority", mint]` | `treasury` | Owner of the treasury's payment-mint token account; signs `transfer_checked` during `pay_coupon` |
| `["coupon_paid", mint, coupon_id, holder]` | `treasury` | Marker created by `pay_coupon`; existence prevents double-payment of the same `(coupon, holder)` pair. `holder` is the wallet proven against the snapshot's Merkle root (the `pay_coupon` argument), not an account in the instruction |
| `["coupon_distribution", mint, coupon_id]` | `treasury` | `CouponDistribution` — payment mint + decimals, effective rate, par value and day-count pinned on the coupon's **first** `pay_coupon` (`init_if_needed`), plus `paid_count` / `total_paid`. Every later payment of that coupon uses only these values, so `set_payment_token` / `set_coupon_rate` / `update_bond_terms` cannot change an open distribution |
| `["factory"]` | `factory` | Singleton `Factory` config PDA (manager pubkey + pause flag); created once by `initialize` |
| `["factory_pending_manager"]` | `factory` | Singleton `FactoryPendingManager` PDA (nominated manager); created/updated by `nominate_manager`, removed by `accept_nomination` / `cancel_nomination` |
| `["asset_class_ownership", config_id]` | `factory` | Per-`config_id` `AssetClassOwnership` PDA (owner + latest_version); created by `create_asset_class`, `owner` updated by `accept_asset_class_ownership` |
| `["asset_class_pending_owner", config_id]` | `factory` | Per-`config_id` `AssetClassPendingOwner` PDA (nominated owner); created/updated by `nominate_asset_class_owner`, removed by `accept_asset_class_ownership` / `cancel_asset_class_ownership` |
| `["asset_class_version", config_id, version]` | `factory` | Per-version `AssetClassVersion` PDA — **zero-copy**, fixed-capacity `[u8; FUNCTIONALITIES_BYTES_MASK]` functionality bit-mask + state; created `Draft` by `init_asset_class_version` with an empty (all-zero) mask (each version is independent — nothing inherited from the previous one), bits freely turned on/off by `enable_asset_class_version_functionalities` / `disable_asset_class_version_functionalities` while `Draft`, sealed `Ready` (immutable) by `finalize_asset_class_version` |
| `["roles", mint, account]` | `access-control` | Per-`(mint, account)` `Roles` PDA — **zero-copy**, fixed-capacity `[u8; ROLES_BYTES_MASK]` role bit-mask; bit `i` = role `i` granted. Bootstrapped for the deployer by `initialize` (CPI from `deploy_mint`, grants `ROLE_ADMIN`); created/updated by `grant_roles` (sets bits), cleared by `revoke_roles`. Seeds are the `"roles"` prefix (`pda_seeds::ROLES`) + the raw `mint` + `account` pubkeys. The same PDA at `["roles", mint, authority]` doubles as the role-check account, loaded as `AccountLoader<Roles>` and read by `require_role`. Mirrored by `common::state::Roles` so `common` can load it without depending on `access-control` |
| `["max_supply", mint]` | `cap` | Typed `MaxSupply` PDA (maximum total supply in raw mint units) — created/overwritten by `set_max_supply`; read by `mint`/`batch_mint` via `cap::require_within_max_supply`. Absent = no cap |
| `["hold_position", mint, token_account]` | `hold` | Per-`(mint, token_account)` `HoldPosition` — `hold_count` only (monotonic, never reset; the next hold gets `hold_id == hold_count + 1`, so ids start at 1). The lien itself is `AccountCompliance.held_amount`. Created by the account's first `create_hold` and never closed |
| `["hold", mint, token_account, hold_id]` | `hold` | Per-arrangement `Hold` (escrow/notary, optional pinned destination, initial/current amount, expiration, status). Persists in its terminal state as the on-chain audit trail |
| `["hold_authority", mint]` | `hold` | Empty PDA; signs the `operations::hold_transfer` CPI so the permanent delegate can move tokens on a hold execution |
| `["nominal_value", mint]` | `nominal-value` | Typed `NominalValue` PDA — currency, decimals, publish type, current nominal value + effective datetime; created by `initialize_nominal_value`, updated by `publish_nominal_value` / `republish_nominal_value` |
| `["document", mint, name]` | `document` | Per-`(mint, name)` `Document` PDA (URI + integrity hash) — created and resized to fit `uri` by `set_document`, closed by `remove_document`. `mint` is stored in the account (not just the seeds) so `getProgramAccounts` + `memcmp(offset=8, mint)` can enumerate a mint's documents off-chain |

Always use `seeds::program` when referencing a PDA owned by another program:
```rust
#[account(seeds = [b"asset_configuration", mint.key().as_ref()], seeds::program = constants::DEPLOY_PROGRAM_ID, bump)]
pub asset_configuration_pda: UncheckedAccount<'info>,
```

---

## Token-2022 Extensions

| Extension | Authority PDA seeds | Owner program | Behaviour |
|---|---|---|---|
| `PermanentDelegate` | `["permanent_delegate", mint]` | `operations` | Burn/transfer from any account |
| `MetadataPointer` | None (immutable) | — | Points to mint itself |
| `Pausable` | `["pausable_authority", mint]` | `pause` | Pause/unpause all Token-2022 operations |
| `PermissionedBurn` | `["permissioned_burn", mint]` | `operations` | Burning requires this authority as an extra signer, so the plain Token-2022 `Burn` is rejected and `operations::burn` / `batch_burn` are the only burn path |
| `TokenMetadata` | `["metadata_update_authority", mint]` | `metadata-update` | Embedded name/symbol/URI + custom fields |
| `TransferHook` | `["transfer_hook_authority", mint]` | `transfer-hook` | Invokes `transfer-hook::execute` on every `transfer_checked`. The hook holds the full compliance suite (deactivation, transfer-mode, control list, frozen account, post-debit cover of the partial-freeze and hold liens) plus the `TRANSFER_HOOK_EXECUTE` functionality check, and writes nothing. It reads no `Instructions` sysvar, so every path (bare `transfer_checked`, `transfer::batch_transfer`, `operations::controller_transfer`, or a CPI from any program) is gated identically — the one exemption is the `permanent_delegate` authority, which skips every check. Its `ExtraAccountMetaList` is capped by Token-2022's 32 KiB heap — see [`docs/transfer-hook.md`](docs/transfer-hook.md#metalist-contents) before adding entries. |

---

## Keeping Docs in Sync

| Change | Update |
|---|---|
| New program | `docs/<name>.md` + link below + `CLAUDE.md` tables |
| New / modified instruction | relevant `docs/` file |
| New role, changed `require_role`, or new CPI-only instruction | `docs/roles.md` |
| New program, changed deployment/setup order, or new key a deployer must manage | `docs/deployment.md` |
| Program ID changed | `common/src/program_ids.rs` + Program IDs table + relevant `docs/` file |
| New PDA | PDA Seed Reference table |

---

## Detailed Program References

- [`docs/common.md`](docs/common.md)
- [`docs/deploy.md`](docs/deploy.md)
- [`docs/mint.md`](docs/mint.md)
- [`docs/metadata-update.md`](docs/metadata-update.md)
- [`docs/freeze.md`](docs/freeze.md)
- [`docs/operations.md`](docs/operations.md)
- [`docs/pause.md`](docs/pause.md)
- [`docs/deactivate.md`](docs/deactivate.md)
- [`docs/transfer-control.md`](docs/transfer-control.md)
- [`docs/transfer.md`](docs/transfer.md)
- [`docs/transfer-hook.md`](docs/transfer-hook.md)
- [`docs/snapshot.md`](docs/snapshot.md)
- [`docs/bond.md`](docs/bond.md)
- [`docs/coupon.md`](docs/coupon.md)
- [`docs/treasury.md`](docs/treasury.md)
- [`docs/factory.md`](docs/factory.md)
- [`docs/access-control.md`](docs/access-control.md)
- [`docs/roles.md`](docs/roles.md) — role → instruction matrix and CPI-only (auxiliary) instructions
- [`docs/deployment.md`](docs/deployment.md) — self-deployment, keys involved, on-chain setup order and upgrade-authority governance
- [`docs/cap.md`](docs/cap.md)
- [`docs/document.md`](docs/document.md)
- [`docs/hold.md`](docs/hold.md)
- [`docs/nominal-value.md`](docs/nominal-value.md)
- [`docs/transfer-hook-heap-oom.md`](docs/transfer-hook-heap-oom.md) — background on the 32 KiB Token-2022 heap limit that drove the verify_transfer + introspection design
- [`docs/TECH_DEBT.md`](docs/TECH_DEBT.md) — known gaps between current behavior and intended design, tracked for future work
