# deploy — Program Reference

Program ID: `HCe5Um7ThFBzDSyn256EPQvyr6jy6E66ydzZ5hMta3Tq`

> **Diagrams:** [2. Mint & authorities](images/MintAndAuthoritiesDesign.drawio.png) · [4. Platform & roles](images/Platform&rolesDesign.drawio.png)

---

## State: `AssetConfiguration`

Seeds: `["asset_configuration", mint]` — one per mint, owned by this program.

```rust
pub struct AssetConfiguration {
    pub asset_class_config_id: u64,   // asset-class PDA seed (1/2)
    pub asset_class_version_id: u64,  // asset-class PDA seed (2/2)
    pub bump: u8,
    pub salt: [u8; 32],               // salt of the mint PDA (opaque)
    pub deployer: Pubkey,             // deployer seed of the mint PDA
}
// LEN = 8 (discriminator) + 8 + 8 + 1 (bump) + 32 (salt) + 32 (deployer) = 89 bytes
```

`salt` + `deployer` are the non-derivable seeds of the mint PDA (`["mint", deployer, salt]`): a PDA address cannot be inverted, so they are stored to resolve mint → salt on-chain, independently of events, and to let anyone re-derive the mint. `salt` sits at offset 25 (after the discriminator, both ids and `bump`), so a mint can be found from its salt alone — without knowing the deployer — with `getProgramAccounts` filtered by `dataSize: 89` and `memcmp { offset: 25, bytes: salt }`. Both are written once by `deploy_mint`, appended after `bump` to keep the earlier field offsets unchanged. `deployer` is a plain record: the `ROLE_ADMIN` it receives can later be revoked, this field cannot change.

`asset_class_config_id` + `asset_class_version_id` are the seed of the factory asset-class PDA
(`["asset_class_version", config_id, version_id]`, owned by `factory`) this mint is
hooked to. The **seed** is stored — not the derived address — so downstream
programs re-derive that PDA with `seeds::program = FACTORY_PROGRAM_ID`, matching
how every other cross-program PDA is referenced in this workspace. There is no
instruction anywhere in the workspace that updates these fields once
`deploy_mint` writes them, so a mint is pinned to one asset-class version
permanently. `deploy_mint` only accepts a pair whose `AssetClassVersion` exists and is
`Finalized` (see `asset_class_version_pda` under [Accounts](#accounts)). By design it does
not check that the deployer owns that asset class: a finalized version is a public template any
deployer can build a mint on — the asset-class owner controls what a version supports, not who
may use it.

The fields are defined in `common::state::AssetConfiguration` so downstream programs can deserialize it without importing `deploy`. This program defines its own `state::AssetConfiguration` with `#[account]` (required for `Account<AssetConfiguration>` usage) whose fields mirror `common`'s version and whose `LEN` delegates to it.

Downstream programs read this account as a typed `Account<AssetConfiguration>` (using `common::state::AssetConfiguration`, seeded with `seeds::program = DEPLOY_PROGRAM_ID`) to pull the asset-class ids for their own `asset_class_version_pda` derivation. There is no longer a `verify_deployer` helper — access is now gated by `require_role` against each caller's own `access-control` `Roles` PDA, not by matching the signer against the `deployer` pubkey stored here.

---

## Instruction: `deploy_mint`

Deploys new Token-2022 mints with all required extensions, hooked to an existing, finalized `factory` asset-class version. This is the entry point for the entire system — all other programs trace authorization back to the `asset_configuration_pda` created here. It also bootstraps access control: a final CPI to `access_control::initialize` grants the deployer `ROLE_ADMIN` on the new mint.

Sets up the following Token-2022 extensions, each governed by a distinct program-derived authority:

| Extension | Authority PDA seeds | Owner program |
|---|---|---|
| Mint authority | `["mint_authority", mint]` | `mint` (`MINT_PROGRAM_ID`) |
| `PermanentDelegate` | `["permanent_delegate", mint]` | `operations` (`OPERATIONS_PROGRAM_ID`) |
| `TransferHook` | `["transfer_hook_authority", mint]` | `transfer-hook` (`TRANSFER_HOOK_PROGRAM_ID`) |
| `MetadataPointer` | n/a (points to mint itself) | none — immutable |
| Metadata update | `["metadata_update_authority", mint]` | `metadata-update` (`METADATA_UPDATE_PROGRAM_ID`) |
| `Pausable` | `["pausable_authority", mint]` | `pause` (`PAUSE_PROGRAM_ID`) |
| `PermissionedBurn` | `["permissioned_burn", mint]` | `operations` (`OPERATIONS_PROGRAM_ID`) |

### Parameters

```rust
pub struct DeployMintParams {
    pub decimals: u8,
    pub name: String,
    pub symbol: String,
    pub uri: String,
    pub additional_metadata: Vec<MetadataField>,  // custom key-value pairs
    pub asset_class_config_id: u64,   // asset-class PDA seed (1/2) — persisted in asset_configuration_pda
    pub asset_class_version_id: u64,  // asset-class PDA seed (2/2) — persisted in asset_configuration_pda
    pub salt: [u8; 32],               // opaque salt of the mint PDA
}

pub struct MetadataField {
    pub key: String,
    pub value: String,
}
```

### Accounts

| Account | Mut | Signer | Type | Notes |
|---|---|---|---|---|
| `payer` | yes | yes | Signer | Pays rent for mint account, `asset_configuration_pda`, `extra_account_meta_list` and `mint_compliance_pda` |
| `deployer` | no | yes | Signer | Granted `ROLE_ADMIN` on this mint in step 15; can be same wallet as `payer` |
| `asset_configuration_pda` | yes | no | `Account<AssetConfiguration>` | init; seeds `["asset_configuration", mint]` |
| `asset_class_version_pda` | no | no | `AccountLoader<AssetClassVersion>` | seeds `["asset_class_version", params.asset_class_config_id, params.asset_class_version_id]`, `seeds::program = FACTORY_PROGRAM_ID`. Must be `Finalized`, else `CommonError::AssetClassVersionNotFinalized`; a version that was never created fails account resolution with `AccountOwnedByWrongProgram` |
| `mint` | yes | no | UncheckedAccount | `init`; PDA of this program, seeds `["mint", deployer, salt]`, owner Token-2022, space `base_size`; Anchor creates it (and handles an address pre-funded with lamports via transfer + allocate + assign) |
| `temp_mint_authority` | no | no | UncheckedAccount | PDA seeds `["temp_mint_authority", mint]`; no storage; used as transient signer for steps 9–12 and the `access_control::initialize` CPI in step 15 |
| `mint_authority` | no | no | UncheckedAccount | seeds `["mint_authority", mint]`, `seeds::program = MINT_PROGRAM_ID` |
| `permanent_delegate_authority` | no | no | UncheckedAccount | seeds `["permanent_delegate", mint]`, `seeds::program = OPERATIONS_PROGRAM_ID` |
| `permissioned_burn_authority` | no | no | UncheckedAccount | seeds `["permissioned_burn", mint]`, `seeds::program = OPERATIONS_PROGRAM_ID` |
| `metadata_update_authority` | no | no | UncheckedAccount | seeds `["metadata_update_authority", mint]`, `seeds::program = METADATA_UPDATE_PROGRAM_ID` |
| `pausable_authority` | no | no | UncheckedAccount | seeds `["pausable_authority", mint]`, `seeds::program = PAUSE_PROGRAM_ID` |
| `transfer_hook_authority` | no | no | UncheckedAccount | seeds `["transfer_hook_authority", mint]`, `seeds::program = TRANSFER_HOOK_PROGRAM_ID` |
| `extra_account_meta_list` | yes | no | UncheckedAccount | seeds `["extra-account-metas", mint]`, `seeds::program = TRANSFER_HOOK_PROGRAM_ID`; created via CPI in step 14 |
| `mint_compliance_pda` | yes | no | UncheckedAccount | seeds `["mint_compliance", mint]`, `seeds::program = TRANSFER_HOOK_PROGRAM_ID`; created via the CPI in step 14. The seeds are declared here (the hook's `init` would check them anyway) so the IDL carries the derivation for clients that resolve accounts from it |
| `transfer_hook_program` | no | no | UncheckedAccount | address constrained to `TRANSFER_HOOK_PROGRAM_ID` |
| `token_2022_program` | no | no | Program<Token2022> | |
| `system_program` | no | no | Program<System> | |
| `rent` | no | no | Sysvar<Rent> | |
| `roles_pda` | yes | no | UncheckedAccount | seeds `["roles", mint, deployer]`, `seeds::program = ACCESS_CONTROL_PROGRAM_ID`; created via the CPI in step 15 |
| `access_control_program` | no | no | UncheckedAccount | address constrained to `ACCESS_CONTROL_PROGRAM_ID`; the program invoked by the step 15 CPI |
| `access_control_event_authority` | no | no | UncheckedAccount | `access-control`'s `#[event_cpi]` PDA (`["__event_authority"]` of `ACCESS_CONTROL_PROGRAM_ID`), constrained by `address = ACCESS_CONTROL_EVENT_AUTHORITY`: the address is precomputed in `common::program_ids` (a unit test re-derives it), so the check costs no bump search and the IDL carries it as a fixed address. Forwarded in the step 15 CPI so `RolesGranted` can be emitted |

### 16-Step Execution

**1 — Mint PDA creation** (Anchor `init` on the `mint` account, before the handler body)
- The mint is a PDA of this program, `["mint", deployer, salt]`, so its address is deterministic from the deployer and the salt, and nobody but the deployer can claim it. The program does not interpret `salt` (32 bytes, the seed-length maximum): the consumer decides how to compute it. Our backend uses `sha256(asset_id)` of the uuid's 16 raw bytes — deliberately **without** the deployer in the hash, so the mint can still be located from the uuid after a deployer key rotation. Re-deploying the same `(deployer, salt)` fails because the account already exists.
- Created with owner Token-2022 and size `base_size` = `ExtensionType::try_calculate_account_len` for the five fixed extensions (PermanentDelegate, MetadataPointer, Pausable, TransferHook, PermissionedBurn). This list must match exactly the set of extensions actually initialized in steps 3–7: `initialize_mint2` (step 8) rejects the mint unless the allocated length equals the length recomputed from the extensions already written.

**2 — Top up lamports for the metadata**
- `metadata_tlv_size` = `TokenMetadata { name, symbol, uri, additional_metadata }.tlv_size_of()`.
- `init` funds only `base_size`; the handler transfers from `payer` the difference up to the rent of `base_size + metadata_tlv_size`, because Token-2022 reallocates in-place when `initialize_token_metadata` is called.

**3 — `initialize_metadata_pointer`**
- Metadata address: the mint itself (self-referential).
- Update authority: `None` — pointer is permanently immutable.

**4 — `initialize_permanent_delegate`**
- Delegate: `permanent_delegate_authority` PDA.

**5 — `initialize_permissioned_burn`**
- Authority: `permissioned_burn_authority` PDA (owned by `operations`).
- Makes the plain Token-2022 `Burn` instruction unusable on this mint: burning requires the extension's own `Burn`/`BurnChecked`, which carries an extra signer slot for this authority. Only `operations` can produce that signature, so `operations::burn` / `batch_burn` become the sole burn path — see [operations.md](operations.md).

**6 — `initialize_pausable`**
- Authority: `pausable_authority` PDA.

**7 — `initialize_transfer_hook`**
- Authority: `transfer_hook_authority` PDA.
- Hook program: `TRANSFER_HOOK_PROGRAM_ID` (`transfer-hook`).
- Token-2022 will invoke the hook on every `transfer_checked`.

**8 — `initialize_mint2`**
- Mint authority: `temp_mint_authority` (this program's PDA — temporary).
- Freeze authority: **`None`**. Freezing is enforced by `freeze`'s marker PDAs, read by `transfer-hook::execute`, not by Token-2022 account state, so no authority would ever sign. There is no `freeze_authority` account in this instruction.

  This is **irreversible by design**: a mint's freeze authority can only be set here, and `set_authority` for `AuthorityType::FreezeAccount` requires the *current* freeze authority to sign — with none set, nothing can ever establish one (Token-2022 returns `MintCannotFreeze`). Mints deployed by this program can therefore never acquire a token-level freeze, only the marker-PDA kind. Adding one back would require a new mint.
- Decimals: from params.

**9 — `initialize_token_metadata`** (signed by `temp_mint_authority`)
- Stores name, symbol, URI in the mint account.
- Update authority: `temp_mint_authority` (temporary, transferred in step 11).

**10 — `update_field` loop** (signed by `temp_mint_authority`)
- One CPI per entry in `additional_metadata`, each writing a `Field::Key(key)` custom field.

**11 — `update_authority`** (signed by `temp_mint_authority`)
- Transfers metadata update authority from `temp_mint_authority` to `metadata_update_authority`.

**12 — `set_authority(MintTokens)`** (signed by `temp_mint_authority`)
- Transfers mint authority from `temp_mint_authority` to `mint_authority`.

**13 — Record the mint configuration**
- Writes `asset_class_config_id` / `asset_class_version_id` (read from the validated `asset_class_version_pda`) and the PDA bump into `asset_configuration_pda`.

**14 — CPI → `initialize_extra_account_meta_list`** (signed by `asset_configuration_pda`)
- Reads `TRANSFER_HOOK_EXECUTE` from `asset_class_version_pda` with `common::is_functionality_enabled` and passes it as the instruction argument.
- Passes `asset_configuration_pda` as signer via `invoke_signed` to prove the call originates from `deploy_mint`.
- Creates, inside `transfer-hook`, the populated `ExtraAccountMetaList` PDA (`["extra-account-metas", mint]`) and the `MintCompliance` record (`["mint_compliance", mint]`) holding that bit, so the hook reads one fixed account per transfer instead of `asset_configuration` → factory → `asset_class_version`. See [`transfer-hook.md`](transfer-hook.md#instruction-initialize_extra_account_meta_list-auxiliary).
- The copy never needs refreshing: this is the only place a mint's version is recorded, and a `Finalized` version is immutable.

**15 — CPI → `access_control::initialize`** (signed by `temp_mint_authority`)
- Grants `ROLE_ADMIN` to the `deployer` on this mint by creating the `roles_pda` (`[mint, deployer]`, owned by `access-control`).
- Passes `temp_mint_authority` as signer via `invoke_signed`; `access-control::initialize` checks the caller is exactly the deploy `["temp_mint_authority", mint]` PDA, so no external wallet can invoke it directly.
- Emits `access-control`'s `RolesGranted` event (via the forwarded `access_control_event_authority`).
- `payer` funds the PDA; `deployer` (the `account` grantee) and `payer` sign the outer `deploy_mint` transaction, and those signatures propagate into the CPI.

### Why `temp_mint_authority`

`initialize_token_metadata` requires the **mint authority** to sign. At deploy time the deployer may not own any of the external authority programs (mint, etc.). By temporarily using a PDA this program owns as mint authority, it can sign that CPI itself, then hand off authority to the correct external programs in steps 11-12.

---

## Events

### `MintDeployed`

Emitted once at the end of a successful `deploy_mint` (step 16), after all
extensions, authorities, the transfer-hook metadata list, and the deployer's
`ROLE_ADMIN` grant are initialized.
Emitted via **`emit_cpi!`** (self-CPI) rather than `emit!` so the payload is
carried in an inner-instruction and cannot be truncated by the ingestion layer —
`deploy` is the first program in the workspace to adopt this pattern.

```rust
#[event]
pub struct MintDeployed {
    pub mint: Pubkey,
    pub deployer: Pubkey,
    pub salt: [u8; 32],        // salt of the mint PDA
    pub decimals: u8,
    pub name: String,
    pub symbol: String,
    pub uri: String,
    pub isin: Option<String>,  // from the additional_metadata entry keyed "isin"
    pub asset_class_config_id: u64,   // asset-class PDA seed (1/2)
    pub asset_class_version_id: u64,  // asset-class PDA seed (2/2)
}
```

**Consumer notes:**
- `#[event_cpi]` appends two accounts to `deploy_mint`: `event_authority`
  (PDA `["__event_authority"]`) and `program`. Clients using `.accounts()` get
  them auto-resolved; `.accountsStrict()` must pass them explicitly.
- The event is **not** in `Program data:` logs. Read it from the transaction's
  inner instructions: strip the 8-byte self-CPI tag, then decode with the
  program event coder (see `tests/program_helpers/deploy/deploy_instruction_helper.ts::getMintDeployedEvent`).

---

## Error Codes

```rust
MintAuthorityMustBeSigner,
InvalidMintAccountSize,
```

Also raised from `common`: `CommonError::AssetClassVersionNotFinalized` (the `asset_class_version_pda` constraint).

---

## Program IDs

Program IDs are imported from `common::program_ids` via `use common::program_ids as constants;` in each instruction file. There is no per-program `constants.rs`.
