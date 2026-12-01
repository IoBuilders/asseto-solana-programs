# Roles and authorization — Reference

This page is the single cross-program view of who may call what. Authorization in this workspace works at five levels, each with its own mechanism. The first is outside this page: the upgrade authority of the deployed programs can replace the code that enforces every other level (see [`deployment.md`](deployment.md#governance-of-the-deployed-programs)). The sections below cover the other four. Per-instruction detail (accounts, errors, events) stays in each program's own doc.

1. [Authorization levels](#authorization-levels)
2. [Factory authorities (platform level)](#factory-authorities-platform-level)
3. [Roles per mint (`access-control`)](#roles-per-mint-access-control)
4. [Auxiliary instructions (CPI-only)](#auxiliary-instructions-cpi-only)
5. [Instructions with their own controls](#instructions-with-their-own-controls)
6. [Keeping this page in sync](#keeping-this-page-in-sync)

Scope: this page covers who is authorized to call an instruction. Most instructions are additionally gated by the asset-class version's functionality bit (`require_functionality`) and by `require_not_paused` / `require_active`; those are documented per program and are not repeated here.

**Planned entries.** Rows marked *(planned)* come from the draft ADR "Dealing - Harmonia" for a future `dealing` program (investor subscriptions and redemptions of a fund). They are **not implemented**: the ADR is in `DRAFT` status, so they can change, and its roles have no numeric id yet (the ADR says they are appended after the current ones). Everything not marked is how the code works today.

---

## Authorization levels

| Level | Who authorizes | Where it is stored | Section |
|---|---|---|---|
| Deployed programs | Upgrade authority of each program | Program account of the upgradeable loader | [`deployment.md`](deployment.md#governance-of-the-deployed-programs) |
| Platform | Factory manager, asset class owner | `Factory`, `AssetClassOwnership` PDAs (`factory`) | [2](#factory-authorities-platform-level) |
| Per mint | `ROLE_*` bit held by the signer on that mint | `Roles` PDA per `(mint, account)` (`access-control`) | [3](#roles-per-mint-access-control) |
| Between programs | A PDA signer owned by one authorized program | Derived from that program's seeds, no stored state | [4](#auxiliary-instructions-cpi-only) |
| Participants | Program-specific rules (token owner, escrow, Token-2022) | Each instruction's own accounts | [5](#instructions-with-their-own-controls) |

### Custody of authorities

The programs only check that the required account signed (and, for roles, holds the bit); they do not distinguish a plain wallet from a multisig. Any account that can sign works, including the vault PDA of a multisig such as Squads. No code change is needed to use one.

The highest-impact authorities are good candidates for a multisig rather than a single key: the factory manager, asset class owners, and on each mint `ROLE_ADMIN`, `ROLE_CONTROLLER` (forced burns and transfers) and `ROLE_DEACTIVATE` (permanent).

Points to plan for:

- A nominated manager or asset class owner must be able to sign the matching `accept_*` instruction. With a multisig, that means an approved proposal.
- `factory::initialize` records the signing `manager`, and `deploy::deploy_mint` grants the first `ROLE_ADMIN` to the deployer who signs. Using a different account later means handing over with `nominate_*` / `grant_roles`.
- Not validated: whether large instructions such as `deploy_mint` or the batch instructions fit in a multisig proposal within Solana's transaction size limit. Check it on devnet before relying on it.

---

## Factory authorities (platform level)

`factory` does not use `access-control` roles, which are per mint. It has two authority accounts of its own, each stored in a PDA and checked by `helpers::verify_*`. Both can be handed over through a two-step nomination (`nominate_*` by the current holder, then `accept_*` by the nominee, or `cancel_*` by the current holder). Every instruction below also requires the factory not to be paused, except `unpause`, which requires it to be paused. See [`factory.md`](factory.md) for accounts and errors.

| Authority | Stored in | Instructions it can call |
|---|---|---|
| **Factory manager** | `Factory.manager` (singleton `["factory"]`) | `nominate_manager`, `cancel_nomination`, `create_asset_class`, `pause`, `unpause` |
| **Pending manager** | `FactoryPendingManager.pending_manager` | `accept_nomination` |
| **Asset class owner** | `AssetClassOwnership.owner` (per `config_id`) | `nominate_asset_class_owner`, `cancel_asset_class_ownership`, `init_asset_class_version`, `enable_asset_class_version_functionalities`, `disable_asset_class_version_functionalities`, `finalize_asset_class_version` |
| **Pending asset class owner** | `AssetClassPendingOwner.pending_owner` | `accept_asset_class_ownership` |

- `initialize` has no authority check: the `manager` account only has to sign, and the `factory` PDA can be created once, so the first successful call fixes the manager.
- The manager creates an asset class and names its first owner; from then on the owner, not the manager, controls that asset class's versions. The owner decides which functionality bits each version enables, which is what later gates the per-mint instructions through `require_functionality`.

---

## Roles per mint (`access-control`)

Role ids are the flat, append-only `u16` constants in [`common::roles`](common.md#module-roles); they are bit positions in the per-`(mint, account)` `Roles` mask managed by [`access-control`](access-control.md). Roles are **per mint**: holding a role on one mint says nothing about another.

### How roles are granted

- The deployer receives `ROLE_ADMIN` automatically during `deploy::deploy_mint`, through a CPI to `access-control::initialize` (see [auxiliary instructions](#auxiliary-instructions-cpi-only)).
- From then on, an account holding `ROLE_ADMIN` grants and revokes any role (including `ROLE_ADMIN`) with `access-control::grant_roles` / `revoke_roles`.
- Roles are independent bits: `ROLE_ADMIN` does **not** imply any other role. An admin that wants to pause a mint must also grant itself `ROLE_PAUSER`.
- The program does not know or check *who* a role holder is (person, multisig, backend service). It only checks the bit.

### Roles

The **Group** column is a documentation grouping only; the code does not define it.

| Id | Role | Group | Instructions it enables |
|---|---|---|---|
| 0 | `ROLE_ADMIN` | Administration | `access-control::grant_roles`, `revoke_roles`; `nominal-value::initialize_nominal_value`; `metadata-update::update_metadata_field` for the `Name` and `Symbol` fields; `dealing::initialize_dealing_fund` *(planned)* |
| 4 | `ROLE_ISSUER` | Issuance and supply | `mint::mint`, `batch_mint` (`mint` is also planned to accept the `dealing` program's `DealingFund` PDA without the role, see [below](#planned-dealingfund-pda-exceptions)) |
| 10 | `ROLE_CAP` | Issuance and supply | `cap::set_max_supply` |
| 1 | `ROLE_CONTROLLER` | Compliance | `operations::burn`, `batch_burn`, `controller_transfer`; `hold::controller_create_hold` (`burn` and `controller_create_hold` are also planned to accept the `DealingFund` PDA without the role, see [below](#planned-dealingfund-pda-exceptions)) |
| 2 | `ROLE_CONTROL_LIST` | Compliance | `transfer-control::initialize`, `add_to_control_list`, `remove_from_control_list` |
| 6 | `ROLE_PAUSER` | Compliance | `pause::pause`, `unpause` |
| 7 | `ROLE_FREEZE_MANAGER` | Compliance | `freeze::freeze_account`, `unfreeze_account`, `freeze_account_partial`, `unfreeze_account_partial` and their four `batch_*` variants |
| 8 | `ROLE_DEACTIVATE` | Compliance | `deactivate::deactivate` |
| 3 | `ROLE_CORPORATE_ACTION` | Corporate actions and treasury | `bond::update_bond_terms`; `coupon::create_coupon`, `set_coupon_rate` |
| 5 | `ROLE_TREASURER` | Corporate actions and treasury | `treasury::pay_coupon`, `set_payment_token` |
| 12 | `ROLE_NOMINAL_VALUE` | Corporate actions and treasury | `nominal-value::publish_nominal_value`, `republish_nominal_value` |
| 9 | `ROLE_CUSTOM_DATA_MANAGER` | Asset data | `metadata-update::remove_metadata_field`; `update_metadata_field` for the `Uri` and custom `Key` fields |
| 11 | `ROLE_DOCUMENT_MANAGER` | Asset data | `document::set_document`, `remove_document` |
| — | `ROLE_DEALING_MANAGER` *(planned)* | Dealing | `dealing::set_orders_enabled`, `set_enabled_modes`, `set_order_limits`, `set_counterparty_cash_account`, `set_dealing_calendar` |
| — | `ROLE_DEALING_SUBMITTER` *(planned)* | Dealing | `dealing::request_deposit`, `request_redeem`. With the fund's `submission_requires_role` true, it is required in addition to being the investor or one of its operators. With false, it lets its holder place orders for any investor, but only within the allowance that investor gave the fund via `approve_dealing` |
| — | `ROLE_DEALING_APPROVER` *(planned)* | Dealing | `dealing::accept_request`, `reject_request`, `resolve_cancellation` |
| — | `ROLE_DEALING_ALLOCATOR` *(planned)* | Dealing | `dealing::allocate_order`, `cancel_order_allocations` |
| — | `ROLE_DEALING_AMENDER` *(planned)* | Dealing | `dealing::amend_allocations` |
| — | `ROLE_DEALING_SETTLER` *(planned)* | Dealing | `dealing::settle_order` |
| — | `ROLE_DEALING_TREASURER` *(planned)* | Dealing | `dealing::sweep_cash` |

`metadata-update::update_metadata_field` is the only instruction whose required role depends on an argument: the handler picks `ROLE_ADMIN` or `ROLE_CUSTOM_DATA_MANAGER` from the field being written.

### Planned: `DealingFund` PDA exceptions

For the planned `dealing` program's own `DealingFund` PDA (seeds `["dealing_fund", mint]` under that program), the ADR chooses to accept it as signer **without** the role in three existing instructions, instead of granting it `ROLE_ISSUER` or `ROLE_CONTROLLER`. The reason given is that the exception is narrower than the role: with `ROLE_CONTROLLER` the PDA could also force transfers and burn any holder's units.

| Existing instruction | Exception for the `DealingFund` PDA *(planned)* |
|---|---|
| `mint::mint` | Accepted as signer without `ROLE_ISSUER`, checked by its address |
| `operations::burn` | Without `ROLE_CONTROLLER`, only from its own units escrow, for `Escrow` redemptions |
| `hold::controller_create_hold` | Without `ROLE_CONTROLLER`, only when it is the hold's escrow and the hold sets `burn_on_execute` |

---

## Auxiliary instructions (CPI-only)

Auxiliary instructions cannot be called by any wallet. Each requires a specific PDA as a `Signer`, derived from the seeds of one authorized program; only that program can produce the signature, via `invoke_signed`. The role check (if any) happens in the instruction that makes the CPI, which is why the last column links back to the role table.

| Auxiliary instruction | Authorized program | Signer PDA | Triggered from (role required there) |
|---|---|---|---|
| `access-control::initialize` | `deploy` | `temp_mint_authority` | `deploy::deploy_mint` (no role; the deployer becomes the first `ROLE_ADMIN`) |
| `transfer-hook::initialize_extra_account_meta_list` | `deploy` | `asset_configuration` (owned by `deploy`) | `deploy::deploy_mint` (no role) |
| `snapshot::take_snapshot` | `coupon` | `coupon_authority` | `coupon::create_coupon` (`ROLE_CORPORATE_ACTION`) |
| `operations::hold_transfer` | `hold` | `hold_authority` | `hold::execute_hold` (escrow of the hold, no role) |
| `operations::hold_burn` *(planned)* | `hold` | `hold_authority` | `hold::execute_hold` for a hold created with `burn_on_execute` (the burn counterpart of `hold_transfer`) |
| `transfer-hook::set_deactivated` | `deactivate` | `registry_writer` | `deactivate::deactivate` (`ROLE_DEACTIVATE`) |
| `transfer-hook::set_freeze` | `freeze` | `registry_writer` | the eight `freeze` instructions (`ROLE_FREEZE_MANAGER`) |
| `transfer-hook::set_transfer_mode` | `transfer-control` | `registry_writer` | `transfer-control::initialize` (`ROLE_CONTROL_LIST`) |
| `transfer-hook::set_in_control_list` | `transfer-control` | `registry_writer` | `add_to_control_list`, `remove_from_control_list` (`ROLE_CONTROL_LIST`) |
| `transfer-hook::set_held_amount` | `hold` | `registry_writer` | `create_hold` (token owner), `controller_create_hold` (`ROLE_CONTROLLER`), `execute_hold`, `release_hold` (escrow), `reclaim_hold` (anyone, after expiry) |

`registry_writer` is the empty `["registry_writer"]` PDA that each of `deactivate`, `freeze`, `transfer-control` and `hold` owns; the hook accepts each setter from exactly one of them, so each capability program can write only its own fields of the compliance registry (see [`transfer-hook.md`](transfer-hook.md)).

---

## Instructions with their own controls

These instructions do not use a role, a factory authority or a program-owned signer PDA. Each has its own control, which is a different mechanism from a role.

| Instruction | Who may call it |
|---|---|
| `hold::create_hold` | The authority (signer) of the token account being held |
| `hold::execute_hold`, `release_hold` | Only the `escrow` recorded in that hold, as a signer |
| `hold::reclaim_hold` | Any signer, but only once the hold has expired |
| `transfer::batch_transfer` | The `source_owner` of the source token account, as a signer (checked by Token-2022's `transfer_checked`) |
| `dealing::set_operator`, `revoke_operator`, `approve_dealing` *(planned)* | The investor (the controller), as a signer |
| `dealing::cancel_request`, `request_cancellation` *(planned)* | The controller, or one of its operators (a `DealingOperator` PDA exists for that sender) |
| `transfer-hook::execute` | Token-2022, on every `transfer_checked`; not a wallet and not a program of this workspace |

---

## Keeping this page in sync

Update this page whenever you add a `ROLE_*` constant, add or change a `require_role` call, change a factory authority check, or add an instruction that requires a program-owned PDA as signer. The role constants themselves live in `common/src/roles.rs`. When the dealing ADR is accepted and implemented, drop the *(planned)* markers, assign the roles their ids and re-check every planned row against the code.
