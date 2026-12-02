import { Keypair, PublicKey, SYSVAR_RENT_PUBKEY } from "@solana/web3.js";
import { createHash, randomUUID } from "crypto";
import {
  DEPLOY_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TRANSFER_HOOK_PROGRAM_ID,
  ACCESS_CONTROL_PROGRAM_ID,
} from "../../utils/address_utils";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { Deploy } from "../../../target/types/deploy";
import { BaseWriteContext, PayerContext } from "../base_helper";
import { getEvent } from "../event_helper";
import { assetConfigurationPda, deployEventAuthorityPda, mintPda, tempMintAuthorityPda } from "./deploy_pda_helper";
import {
  extraAccountMetaListPda,
  mintCompliancePda,
  transferHookAuthorityPda,
} from "../transfer_hook/transfer_hook_pda_helper";
import { permanentDelegatePda, permissionedBurnPda } from "../operations/operations_pda_helper";
import { pausableAuthorityPda } from "../pause/pause_pda_helper";
import { mintAuthorityPda } from "../mint/mint_pda_helper";
import { metadataUpdateAuthorityPda } from "../metadata_update/metadata_update_pda_helper";
import { accessControlEventAuthorityPda, rolesPda } from "../access_control/access_control_pda_helper";
import { assetClassVersionPda, ensureAssetClassVersionFinalized } from "../factory/factory_pda_helper";

export function getDeployProgram(): Program<Deploy> {
  return anchor.workspace.Deploy as Program<Deploy>;
}

// ── deploy_mint ──────────────────────────────────────────────────────────────

type DeployMintContext = BaseWriteContext &
  PayerContext & {
    deployer?: Keypair;
    /** Replaces the derived address of these accounts, to exercise the program's checks. */
    accountOverrides?: { mintCompliancePda?: PublicKey; accessControlEventAuthority?: PublicKey };
  };

type DeployMintArgs = {
  decimals?: number;
  name?: string;
  symbol?: string;
  uri?: string;
  additionalMetadata?: { key: string; value: string }[];
  assetClassConfigId?: anchor.BN | number;
  assetClassVersionId?: anchor.BN | number;
  /** Raw 16-byte uuid; a random one is generated when omitted. The mint salt is `sha256(assetId)`. */
  assetId?: Uint8Array;
  ensureAssetClassVersionFinalized?: boolean;
};

/** Salt convention of the backend: `sha256(assetId)`. The program treats the salt as opaque. */
export function saltFromAssetId(assetId: Uint8Array): Uint8Array {
  return Uint8Array.from(createHash("sha256").update(assetId).digest());
}

export function newAssetId(): Uint8Array {
  return Uint8Array.from(Buffer.from(randomUUID().replace(/-/g, ""), "hex"));
}

function getDefaultArgs(): Required<DeployMintArgs> {
  return {
    decimals: 6,
    name: "Test Token",
    symbol: "TEST_TOKEN",
    uri: "https://example.com/metadata.json",
    additionalMetadata: [],
    assetClassConfigId: new anchor.BN(0),
    assetClassVersionId: new anchor.BN(0),
    assetId: newAssetId(),
    ensureAssetClassVersionFinalized: true,
  };
}

export async function deployMint(
  callContext?: DeployMintContext,
  args?: DeployMintArgs
): Promise<{ mint: PublicKey; signature: string }> {
  const program = getDeployProgram();
  const effectiveArgs: Required<DeployMintArgs> = {
    ...getDefaultArgs(),
    ...args,
  };

  const deployer = callContext?.deployer ?? program.provider.wallet.payer;
  const salt = saltFromAssetId(effectiveArgs.assetId);
  const mint = mintPda(deployer.publicKey, salt);
  const signers = callContext?.signers ? callContext.signers : [deployer];
  const assetClassConfigId = new anchor.BN(effectiveArgs.assetClassConfigId);
  const assetClassVersionId = new anchor.BN(effectiveArgs.assetClassVersionId);

  if (effectiveArgs.ensureAssetClassVersionFinalized) {
    await ensureAssetClassVersionFinalized(assetClassConfigId, assetClassVersionId);
  }

  const signature = await getDeployProgram()
    .methods.deployMint({
      decimals: effectiveArgs.decimals,
      name: effectiveArgs.name,
      symbol: effectiveArgs.symbol,
      uri: effectiveArgs.uri,
      additionalMetadata: effectiveArgs.additionalMetadata,
      assetClassConfigId,
      assetClassVersionId,
      salt: Array.from(salt),
    })
    .accountsStrict({
      payer: callContext?.payer ?? deployer.publicKey,
      deployer: deployer.publicKey,
      mint: mint,
      assetConfigurationPda: assetConfigurationPda(mint),
      assetClassVersionPda: assetClassVersionPda(assetClassConfigId, assetClassVersionId),
      tempMintAuthority: tempMintAuthorityPda(mint),
      mintAuthority: mintAuthorityPda(mint),
      permanentDelegateAuthority: permanentDelegatePda(mint),
      permissionedBurnAuthority: permissionedBurnPda(mint),
      metadataUpdateAuthority: metadataUpdateAuthorityPda(mint),
      pausableAuthority: pausableAuthorityPda(mint),
      transferHookAuthority: transferHookAuthorityPda(mint),
      extraAccountMetaList: extraAccountMetaListPda(mint),
      mintCompliancePda: mintCompliancePda(mint),
      transferHookProgram: TRANSFER_HOOK_PROGRAM_ID,
      token2022Program: TOKEN_2022_PROGRAM_ID,
      systemProgram: SYSTEM_PROGRAM_ID,
      rent: SYSVAR_RENT_PUBKEY,
      eventAuthority: deployEventAuthorityPda(),
      program: DEPLOY_PROGRAM_ID,
      rolesPda: rolesPda(mint, deployer.publicKey),
      accessControlProgram: ACCESS_CONTROL_PROGRAM_ID,
      accessControlEventAuthority: accessControlEventAuthorityPda(),
      ...callContext?.accountOverrides,
    })
    .signers(signers)
    .rpc({ commitment: "confirmed" });

  return { mint: mint, signature };
}

/**
 * Like `deployMint`, but passes only the accounts the IDL cannot derive and lets the Anchor client
 * resolve the rest from the IDL's PDA seeds — the way IDL-driven clients (dlt-ingress) build the call.
 */
export async function deployMintResolvingAccountsFromIdl(
  callContext?: DeployMintContext,
  args?: DeployMintArgs
): Promise<{ mint: PublicKey; signature: string }> {
  const program = getDeployProgram();
  const effectiveArgs: Required<DeployMintArgs> = {
    ...getDefaultArgs(),
    ...args,
  };

  const deployer = callContext?.deployer ?? program.provider.wallet.payer;
  const salt = saltFromAssetId(effectiveArgs.assetId);
  const signers = callContext?.signers ? callContext.signers : [deployer];
  const assetClassConfigId = new anchor.BN(effectiveArgs.assetClassConfigId);
  const assetClassVersionId = new anchor.BN(effectiveArgs.assetClassVersionId);

  if (effectiveArgs.ensureAssetClassVersionFinalized) {
    await ensureAssetClassVersionFinalized(assetClassConfigId, assetClassVersionId);
  }

  const signature = await program.methods
    .deployMint({
      decimals: effectiveArgs.decimals,
      name: effectiveArgs.name,
      symbol: effectiveArgs.symbol,
      uri: effectiveArgs.uri,
      additionalMetadata: effectiveArgs.additionalMetadata,
      assetClassConfigId,
      assetClassVersionId,
      salt: Array.from(salt),
    })
    .accounts({
      payer: callContext?.payer ?? deployer.publicKey,
      deployer: deployer.publicKey,
    })
    .signers(signers)
    .rpc({ commitment: "confirmed" });

  return { mint: mintPda(deployer.publicKey, salt), signature };
}

type MintDeployedEvent = {
  mint: PublicKey;
  deployer: PublicKey;
  salt: number[];
  decimals: number;
  name: string;
  symbol: string;
  uri: string;
  isin: string | null;
  assetClassConfigId: anchor.BN;
  assetClassVersionId: anchor.BN;
};

/**
 * Decodes the `MintDeployed` event from a `deploy_mint` transaction. The coder
 * returns the name in camelCase (`mintDeployed`). Delegates to the shared,
 * emit!/emit_cpi!-agnostic event helper.
 */
export async function getMintDeployedEvent(signature: string) {
  return getEvent<MintDeployedEvent>(getDeployProgram(), signature, "mintDeployed");
}
