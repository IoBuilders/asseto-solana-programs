import * as anchor from "@anchor-lang/core";
import { AnchorError } from "@anchor-lang/core";
import { SendTransactionError } from "@solana/web3.js";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  getMetadataPointerState,
  getPermanentDelegate,
  getPausableConfig,
  getPermissionedBurn,
} from "@solana/spl-token";
import { assert } from "chai";
import { DEPLOY_PROGRAM_ID, TRANSFER_HOOK_PROGRAM_ID } from "./utils/address_utils";
import {
  deployMint,
  deployMintResolvingAccountsFromIdl,
  getMintDeployedEvent,
  newAssetId,
  saltFromAssetId,
} from "./program_helpers/deploy/deploy_instruction_helper";
import {
  assetConfigurationPdaWithBump,
  getAssetConfiguration,
  mintPda,
} from "./program_helpers/deploy/deploy_pda_helper";
import { permanentDelegatePda, permissionedBurnPda } from "./program_helpers/operations/operations_pda_helper";
import { pausableAuthorityPda } from "./program_helpers/pause/pause_pda_helper";
import { mintAuthorityPda } from "./program_helpers/mint/mint_pda_helper";
import { metadataUpdateAuthorityPda } from "./program_helpers/metadata_update/metadata_update_pda_helper";
import { getMint, getTokenMetadata } from "./program_helpers/spl_token_helper";
import { getRolesGrantedEvent } from "./program_helpers/access_control/access_control_instruction_helper";
import { getRoles, isRoleGranted, rolesPdaWithBump } from "./program_helpers/access_control/access_control_pda_helper";
import { ROLE_ADMIN } from "./utils/roles";
import {
  extraAccountMetaListPda,
  getExtraAccountMetaEntries,
  getMintCompliance,
  mintCompliancePda,
  mintCompliancePdaWithBump,
} from "./program_helpers/transfer_hook/transfer_hook_pda_helper";
import {
  ASSET_CLASS_VERSION_STATE_DRAFT,
  clearAssetClassVersion,
  setAssetClassVersion,
} from "./program_helpers/factory/factory_pda_helper";

// ── Test mint parameters ───────────────────────────────────────────────────────
const MINT_DECIMALS = 6;
const MINT_NAME = "CMTAT Test Token";
const MINT_SYMBOL = "CMTAT";
const MINT_URI = "https://example.com/metadata.json";
const MINT_ISIN_KEY = "isin";
const MINT_ISIN_VALUE = "CH0012221716";
// Asset-class PDA seed (config_id, version_id) the mint is hooked to.
const MINT_ASSET_CLASS_CONFIG_ID = 7;
const MINT_ASSET_CLASS_VERSION_ID = 3;
// Versions under the same config the failure cases plant themselves; kept apart from the
// happy-path one so the helper's auto-finalization never touches them.
const DRAFT_ASSET_CLASS_VERSION_ID = 4;
const MISSING_ASSET_CLASS_VERSION_ID = 5;

describe("deploy", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  it("deploy_mint: deploys a Token-2022 mint with all extensions and metadata", async () => {
    const deployer = provider.wallet.payer;
    const assetId = newAssetId();
    const { mint, signature } = await deployMint(
      { deployer },
      {
        assetId,
        decimals: MINT_DECIMALS,
        name: MINT_NAME,
        symbol: MINT_SYMBOL,
        uri: MINT_URI,
        additionalMetadata: [{ key: MINT_ISIN_KEY, value: MINT_ISIN_VALUE }],
        assetClassConfigId: MINT_ASSET_CLASS_CONFIG_ID,
        assetClassVersionId: MINT_ASSET_CLASS_VERSION_ID,
      }
    );
    const mintAuthority = mintAuthorityPda(mint);
    const permanentDelegateAuthority = permanentDelegatePda(mint);
    const permissionedBurnAuthority = permissionedBurnPda(mint);
    const metadataUpdateAuthority = metadataUpdateAuthorityPda(mint);
    const pausableAuthority = pausableAuthorityPda(mint);
    const mintInfo = await getMint(mint);
    const assetConfigurationAccount = await getAssetConfiguration(mint);
    const metadataPointerState = getMetadataPointerState(mintInfo);
    const permanentDelegateState = getPermanentDelegate(mintInfo);
    const permissionedBurnState = getPermissionedBurn(mintInfo);
    const pausableState = getPausableConfig(mintInfo);
    const metadata = await getTokenMetadata(mint);

    // ── Assertions: mint core ──────────────────────────────────────────────────
    assert.isTrue(mintInfo.isInitialized, "mint should be initialized");
    assert.equal(mintInfo.decimals, MINT_DECIMALS);
    assert.equal(mintInfo.supply.toString(), "0");
    // Deployed with no freeze authority at all, and it can never be added later:
    // `set_authority` needs the current freeze authority to sign. Freezing is
    // enforced by `freeze`'s marker PDAs, read by `transfer-hook::execute`.
    assert.isNull(mintInfo.freezeAuthority ?? null, "mint should have no freeze authority");
    assert.equal(
      mintInfo.mintAuthority?.toBase58(),
      mintAuthority.toBase58(),
      "mint authority should be the external PDA"
    );

    // ── Assertions: MetadataPointer ────────────────────────────────────────────
    assert.equal(
      metadataPointerState?.metadataAddress?.toBase58(),
      mint.toBase58(),
      "metadata should point to the mint itself"
    );
    assert.isNull(metadataPointerState?.authority ?? null, "metadata pointer authority should be null (immutable)");

    // ── Assertions: PermanentDelegate ─────────────────────────────────────────
    assert.equal(
      permanentDelegateState?.delegate?.toBase58(),
      permanentDelegateAuthority.toBase58(),
      "permanent delegate authority mismatch"
    );

    // ── Assertions: PermissionedBurn ──────────────────────────────────────────
    assert.equal(
      permissionedBurnState?.authority?.toBase58(),
      permissionedBurnAuthority.toBase58(),
      "permissioned burn authority mismatch"
    );

    // ── Assertions: Pausable ───────────────────────────────────────────────────
    assert.equal(pausableState?.authority?.toBase58(), pausableAuthority.toBase58(), "pausable authority mismatch");
    assert.equal(pausableState?.paused, false, "mint should be paused");

    // ── Assertions: Token metadata ─────────────────────────────────────────────
    assert.equal(metadata?.name, MINT_NAME);
    assert.equal(metadata?.symbol, MINT_SYMBOL);
    assert.equal(metadata?.uri, MINT_URI);
    assert.equal(
      metadata?.updateAuthority?.toBase58(),
      metadataUpdateAuthority.toBase58(),
      "metadata update authority mismatch"
    );
    assert.deepEqual(
      metadata?.additionalMetadata,
      [[MINT_ISIN_KEY, MINT_ISIN_VALUE]],
      "additional metadata should contain the ISIN field"
    );

    // ── Assertions: Asset configuration PDA ─────────────────────────────────────
    // Verify the stored bump is consistent with the derived PDA address.
    const [, expectedBump] = assetConfigurationPdaWithBump(mint);
    assert.equal(assetConfigurationAccount.bump, expectedBump, "stored bump should match the canonical PDA bump");
    assert.deepEqual(assetConfigurationAccount.salt, Array.from(saltFromAssetId(assetId)), "stored salt should match");
    assert.equal(
      assetConfigurationAccount.deployer.toBase58(),
      deployer.publicKey.toBase58(),
      "stored deployer should match"
    );
    // The asset-class PDA seed (config_id, version_id) is persisted verbatim.
    assert.equal(
      assetConfigurationAccount.assetClassConfigId.toNumber(),
      MINT_ASSET_CLASS_CONFIG_ID,
      "asset configuration PDA should record the asset-class config id"
    );
    assert.equal(
      assetConfigurationAccount.assetClassVersionId.toNumber(),
      MINT_ASSET_CLASS_VERSION_ID,
      "asset configuration PDA should record the asset-class version id"
    );

    // ── Assertions: Deployer has been granted Admin Role ─────────
    const [, expectedRolesBump] = rolesPdaWithBump(mint, deployer.publicKey);
    const roles = [ROLE_ADMIN];
    const rolesAccount = await getRoles(mint, deployer.publicKey);

    assert.equal(rolesAccount.bump, expectedRolesBump, "stored bump should be the canonical PDA bump");

    for (const r of roles) {
      assert.isTrue(isRoleGranted(rolesAccount.mask, r), `role ${r} should be granted`);
    }

    const rolesEvent = await getRolesGrantedEvent(signature);
    assert.isNotNull(rolesEvent, "RolesGranted event should be emitted by the access-control CPI");
    assert.equal(rolesEvent!.mint.toBase58(), mint.toBase58());
    assert.equal(rolesEvent!.account.toBase58(), deployer.publicKey.toBase58());
    assert.deepEqual(rolesEvent!.roles, roles);

    // ── Assertions: MintDeployed event ─────────────────────────────────────────
    const event = await getMintDeployedEvent(signature);
    assert.isNotNull(event, "MintDeployed event should be emitted");
    assert.equal(event!.mint.toBase58(), mint.toBase58(), "event mint should match the deployed mint");
    assert.equal(event!.deployer.toBase58(), deployer.publicKey.toBase58(), "event deployer should match");
    assert.deepEqual(event!.salt, Array.from(saltFromAssetId(assetId)), "event salt should match");
    assert.equal(
      mint.toBase58(),
      mintPda(deployer.publicKey, saltFromAssetId(assetId)).toBase58(),
      "mint should be the PDA"
    );
    assert.equal(event!.decimals, MINT_DECIMALS);
    assert.equal(event!.name, MINT_NAME);
    assert.equal(event!.symbol, MINT_SYMBOL);
    assert.equal(event!.uri, MINT_URI);
    assert.equal(event!.isin, MINT_ISIN_VALUE, "isin should be taken from the additional_metadata 'isin' entry");
    assert.equal(
      event!.assetClassConfigId.toNumber(),
      MINT_ASSET_CLASS_CONFIG_ID,
      "event should carry the asset-class config id"
    );
    assert.equal(
      event!.assetClassVersionId.toNumber(),
      MINT_ASSET_CLASS_VERSION_ID,
      "event should carry the asset-class version id"
    );
  });

  it("deploy_mint: MintDeployed event has a null isin when no isin metadata is provided", async () => {
    const { signature } = await deployMint({}, { additionalMetadata: [] });

    const event = await getMintDeployedEvent(signature);

    assert.isNotNull(event, "MintDeployed event should be emitted");
    assert.isNull(event!.isin ?? null, "isin should be null when no 'isin' metadata entry exists");
  });

  it("deploy_mint: fails when attempting to deploy an already-deployed mint", async () => {
    const assetId = newAssetId();
    await deployMint({}, { assetId });

    // Attempt to deploy the same mint again (by using the same mint pda) — asset_configuration_pda already exists,
    // so Anchor's `init` constraint rejects it before the instruction body runs.
    try {
      await deployMint({}, { assetId });

      assert.fail("Expected re-deploy to fail but it succeeded");
    } catch (err) {
      assert.instanceOf(err, SendTransactionError, "error should be a SendTransactionError");
      const logs = (err as SendTransactionError).logs ?? [];
      assert.isTrue(
        logs.some((l) => l.includes("already in use")),
        "transaction logs should mention account already in use"
      );
    }
  });

  it("deploy_mint: succeeds when the mint PDA address was pre-funded with lamports", async () => {
    const deployer = provider.wallet.payer;
    const assetId = newAssetId();
    const address = mintPda(deployer.publicKey, saltFromAssetId(assetId));
    await provider.sendAndConfirm(
      new Transaction().add(
        SystemProgram.transfer({ fromPubkey: deployer.publicKey, toPubkey: address, lamports: 1_000_000 })
      )
    );

    const { mint } = await deployMint({ deployer }, { assetId });

    assert.equal(mint.toBase58(), address.toBase58());
    assert.equal((await getMint(mint)).decimals, 6);
  });

  it("deploy_mint: the mint can be located from the salt alone with a memcmp on AssetConfiguration", async () => {
    const assetId = newAssetId();
    const salt = saltFromAssetId(assetId);
    const { mint } = await deployMint({}, { assetId });

    const found = await provider.connection.getProgramAccounts(DEPLOY_PROGRAM_ID, {
      commitment: "confirmed",
      filters: [{ dataSize: 89 }, { memcmp: { offset: 25, bytes: new PublicKey(salt).toBase58() } }],
    });

    assert.lengthOf(found, 1, "exactly one AssetConfiguration should match the salt");
    assert.equal(found[0].pubkey.toBase58(), assetConfigurationPdaWithBump(mint)[0].toBase58());
  });

  it("deploy_mint: fails with AssetClassVersionNotFinalized when the asset-class version is still a draft", async () => {
    const configId = new anchor.BN(MINT_ASSET_CLASS_CONFIG_ID);
    const versionId = new anchor.BN(DRAFT_ASSET_CLASS_VERSION_ID);
    await setAssetClassVersion(configId, versionId, { state: ASSET_CLASS_VERSION_STATE_DRAFT });

    try {
      await deployMint(
        {},
        {
          assetClassConfigId: configId,
          assetClassVersionId: versionId,
          ensureAssetClassVersionFinalized: false,
        }
      );
      assert.fail("Expected AssetClassVersionNotFinalized error but instruction succeeded");
    } catch (err) {
      assert.instanceOf(err, AnchorError, "error should be an AnchorError");
      const anchorErr = err as AnchorError;
      assert.equal(
        anchorErr.error.errorCode.code,
        "AssetClassVersionNotFinalized",
        "error code should be AssetClassVersionNotFinalized"
      );
    }
  });

  it("deploy_mint: fails when the asset-class version does not exist", async () => {
    const configId = new anchor.BN(MINT_ASSET_CLASS_CONFIG_ID);
    const versionId = new anchor.BN(MISSING_ASSET_CLASS_VERSION_ID);
    await clearAssetClassVersion(configId, versionId);

    try {
      await deployMint(
        {},
        {
          assetClassConfigId: configId,
          assetClassVersionId: versionId,
          ensureAssetClassVersionFinalized: false,
        }
      );
      assert.fail("Expected deploy against a missing asset-class version to fail but it succeeded");
    } catch (err) {
      assert.instanceOf(err, AnchorError, "error should be an AnchorError");
      const anchorErr = err as AnchorError;
      assert.equal(
        anchorErr.error.errorCode.code,
        "AccountOwnedByWrongProgram",
        "error code should be AccountOwnedByWrongProgram"
      );
    }
  });

  it("deploy_mint: every account except payer and deployer can be resolved from the IDL", async () => {
    const deployer = provider.wallet.payer;
    const assetId = newAssetId();

    const { mint } = await deployMintResolvingAccountsFromIdl({ deployer }, { assetId });

    assert.equal(mint.toBase58(), mintPda(deployer.publicKey, saltFromAssetId(assetId)).toBase58());
    assert.equal((await getMint(mint)).decimals, 6);
    assert.isNotNull(await getMintCompliance(mint), "MintCompliance should be created");
    const rolesAccount = await getRoles(mint, deployer.publicKey);
    assert.isTrue(isRoleGranted(rolesAccount.mask, ROLE_ADMIN), "deployer should hold ROLE_ADMIN");
  });

  it("deploy_mint: succeeds when the hook's metalist and MintCompliance addresses were pre-funded with lamports", async () => {
    const deployer = provider.wallet.payer;
    const assetId = newAssetId();
    const expectedMint = mintPda(deployer.publicKey, saltFromAssetId(assetId));
    const [mintCompliance, expectedBump] = mintCompliancePdaWithBump(expectedMint);
    const metalist = extraAccountMetaListPda(expectedMint);
    await provider.sendAndConfirm(
      new Transaction().add(
        SystemProgram.transfer({ fromPubkey: deployer.publicKey, toPubkey: mintCompliance, lamports: 1_000_000 }),
        SystemProgram.transfer({ fromPubkey: deployer.publicKey, toPubkey: metalist, lamports: 1_000_000 })
      )
    );

    const { mint } = await deployMint({ deployer }, { assetId });

    const record = await getMintCompliance(mint);
    assert.isNotNull(record, "MintCompliance should be created on the pre-funded address");
    assert.equal(record!.mint.toBase58(), mint.toBase58());
    assert.equal(record!.version, 1);
    assert.equal(record!.bump, expectedBump, "record should store the canonical bump");
    for (const address of [mintCompliance, metalist]) {
      const info = await provider.connection.getAccountInfo(address, "confirmed");
      assert.isTrue(info!.owner.equals(TRANSFER_HOOK_PROGRAM_ID), "account should be owned by the hook");
      const rent = await provider.connection.getMinimumBalanceForRentExemption(info!.data.length);
      assert.isAtLeast(info!.lamports, rent, "account should be rent-exempt");
    }
    const entries = await getExtraAccountMetaEntries(mint);
    assert.equal(entries.length, 3, "metalist should hold its 3 entries");
  });

  it("deploy_mint: fails with ConstraintSeeds when mint_compliance_pda is not the mint's MintCompliance PDA", async () => {
    try {
      await deployMint({ accountOverrides: { mintCompliancePda: Keypair.generate().publicKey } });
      assert.fail("Expected deploy with a wrong mint_compliance_pda to fail but it succeeded");
    } catch (err) {
      assert.instanceOf(err, AnchorError, "error should be an AnchorError");
      const anchorErr = err as AnchorError;
      assert.equal(anchorErr.error.errorCode.code, "ConstraintSeeds");
      assert.include(anchorErr.error.origin as string, "mint_compliance_pda");
    }
  });

  it("deploy_mint: fails with ConstraintSeeds when mint_compliance_pda belongs to another mint", async () => {
    const { mint: otherMint } = await deployMint();
    try {
      await deployMint({ accountOverrides: { mintCompliancePda: mintCompliancePda(otherMint) } });
      assert.fail("Expected deploy with another mint's mint_compliance_pda to fail but it succeeded");
    } catch (err) {
      assert.instanceOf(err, AnchorError, "error should be an AnchorError");
      assert.equal((err as AnchorError).error.errorCode.code, "ConstraintSeeds");
    }
  });

  it("deploy_mint: fails with ConstraintAddress when access_control_event_authority is not access-control's", async () => {
    try {
      await deployMint({ accountOverrides: { accessControlEventAuthority: Keypair.generate().publicKey } });
      assert.fail("Expected deploy with a wrong access_control_event_authority to fail but it succeeded");
    } catch (err) {
      assert.instanceOf(err, AnchorError, "error should be an AnchorError");
      const anchorErr = err as AnchorError;
      assert.equal(anchorErr.error.errorCode.code, "ConstraintAddress");
      assert.include(anchorErr.error.origin as string, "access_control_event_authority");
    }
  });
});
