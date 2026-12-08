"use client";
// Local data hooks for /trade (src/lib has no shared hooks yet). Polls the market, the trader's
// position, the oracle, the current risk window and the trader's test-USDC balance.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { POLL_MS } from "@/lib/config";
import { priorityFeeIxs } from "@/lib/settings";
import { trackTx } from "@/lib/journal";
import { ASTRAEA_PROGRAM_ID, describeError } from "@/lib/program";
import { ata, faucetClaimPda, marketPda, positionPda } from "@/lib/pda";
import {
  decodeMarket,
  decodeMockOracle,
  decodePosition,
  decodePriceUpdateV2,
  decodeRiskWindow,
  sameBytes,
  type MarketAccount,
  type OracleReading,
  type PositionAccount,
  type RiskWindowAccount,
} from "./decode";

/** Unix seconds, refreshed every second (for oracle age / countdowns). */
export function useNowSecs(): bigint {
  const [now, setNow] = useState<bigint>(() => BigInt(Math.floor(Date.now() / 1000)));
  useEffect(() => {
    const id = setInterval(() => setNow(BigInt(Math.floor(Date.now() / 1000))), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

export interface TradeData {
  loading: boolean;
  error: string | null;
  marketAddress: PublicKey;
  market: MarketAccount | null;
  /** True once the market PDA was fetched and does not exist. */
  marketMissing: boolean;
  oracle: OracleReading | null;
  oracleError: string | null;
  position: PositionAccount | null;
  riskWindow: RiskWindowAccount | null;
  /** Trader's test-USDC ATA balance (1e6); null = no ATA / not connected. */
  walletUsdc: bigint | null;
  /** Unix time of this wallet's last faucet claim for the collateral mint; null = never claimed. */
  lastFaucetClaimTs: bigint | null;
  /** Slot of the last successful refresh. */
  slot: number | null;
  refresh: () => void;
}

export function useTradeData(symbol: string): TradeData {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const marketAddress = useMemo(() => marketPda(symbol), [symbol]);
  const [state, setState] = useState<Omit<TradeData, "refresh" | "marketAddress">>({
    loading: true,
    error: null,
    market: null,
    marketMissing: false,
    oracle: null,
    oracleError: null,
    position: null,
    riskWindow: null,
    walletUsdc: null,
    lastFaucetClaimTs: null,
    slot: null,
  });
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  const reqId = useRef(0);

  useEffect(() => {
    setState((s) => ({ ...s, loading: true, market: null, position: null, oracle: null, riskWindow: null, marketMissing: false }));
  }, [symbol, publicKey]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const id = ++reqId.current;
      try {
        const marketInfo = await connection.getAccountInfo(marketAddress, "confirmed");
        if (cancelled || id !== reqId.current) return;
        if (!marketInfo) {
          setState((s) => ({ ...s, loading: false, error: null, market: null, marketMissing: true }));
          return;
        }
        if (!marketInfo.owner.equals(ASTRAEA_PROGRAM_ID)) throw new Error("Market account is not owned by the Astraea program.");
        const market = decodeMarket(marketInfo.data);

        const posKey = publicKey ? positionPda(marketAddress, publicKey) : null;
        const usdcKey = publicKey ? ata(market.collateralMint, publicKey) : null;
        const claimKey = publicKey ? faucetClaimPda(market.collateralMint, publicKey) : null;
        const keys: (PublicKey | null)[] = [market.oracle, posKey, market.currentRiskWindow.equals(PublicKey.default) ? null : market.currentRiskWindow, usdcKey, claimKey];
        const present = keys.filter((k): k is PublicKey => k !== null);
        const res = await connection.getMultipleAccountsInfoAndContext(present, "confirmed");
        if (cancelled || id !== reqId.current) return;
        const infoOf = (k: PublicKey | null) => (k ? res.value[present.indexOf(k)] ?? null : null);

        let oracle: OracleReading | null = null;
        let oracleError: string | null = null;
        const oi = infoOf(keys[0] ?? null);
        try {
          if (!oi) oracleError = "Oracle account not found.";
          else if (market.oracleMode === "MOCK") oracle = decodeMockOracle(oi.data);
          else {
            oracle = decodePriceUpdateV2(oi.data);
            if (oracle.feedId && !sameBytes(oracle.feedId, market.pythFeed)) oracleError = "Pyth feed id does not match the market.";
          }
        } catch (e) {
          oracleError = describeError(e);
        }

        let position: PositionAccount | null = null;
        const pi = infoOf(posKey);
        if (pi && pi.owner.equals(ASTRAEA_PROGRAM_ID)) position = decodePosition(pi.data);

        let riskWindow: RiskWindowAccount | null = null;
        const wi = infoOf(keys[2] ?? null);
        if (wi && wi.owner.equals(ASTRAEA_PROGRAM_ID)) {
          try {
            riskWindow = decodeRiskWindow(wi.data);
          } catch {
            riskWindow = null;
          }
        }

        let walletUsdc: bigint | null = null;
        const ui = infoOf(usdcKey);
        if (ui && ui.data.length >= 72) {
          // SPL token account: mint(32) owner(32) amount(u64 LE)
          let v = 0n;
          for (let i = 71; i >= 64; i--) v = (v << 8n) | BigInt(ui.data[i]!);
          walletUsdc = v;
        }

        // FaucetClaim: disc 8 | claimer 32 | mint 32 | bump 1 | last_claim_ts i64 LE
        let lastFaucetClaimTs: bigint | null = null;
        const ci = infoOf(claimKey);
        if (ci && ci.owner.equals(ASTRAEA_PROGRAM_ID) && ci.data.length >= 81) {
          let v = 0n;
          for (let i = 80; i >= 73; i--) v = (v << 8n) | BigInt(ci.data[i]!);
          lastFaucetClaimTs = BigInt.asIntN(64, v);
        }

        setState({
          loading: false,
          error: null,
          market,
          marketMissing: false,
          oracle,
          oracleError,
          position,
          riskWindow,
          walletUsdc,
          lastFaucetClaimTs,
          slot: res.context.slot,
        });
      } catch (e) {
        if (cancelled || id !== reqId.current) return;
        setState((s) => ({ ...s, loading: false, error: describeError(e) }));
      }
    };
    void load();
    const t = setInterval(() => void load(), POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [connection, marketAddress, publicKey, tick]);

  return { ...state, marketAddress, refresh };
}

export type TxStatus =
  | { kind: "idle" }
  | { kind: "pending"; label: string }
  | { kind: "success"; label: string; signature: string }
  | { kind: "error"; label: string; message: string };

/** Sends one transaction through the connected wallet and confirms it. */
export function useSendTx(onDone?: () => void) {
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();
  const [status, setStatus] = useState<TxStatus>({ kind: "idle" });

  const send = useCallback(
    async (label: string, ixs: TransactionInstruction[]) => {
      if (!publicKey) {
        setStatus({ kind: "error", label, message: "Connect a wallet first." });
        return;
      }
      setStatus({ kind: "pending", label });
      const j = trackTx(label, publicKey.toBase58());
      try {
        const latest = await connection.getLatestBlockhash("confirmed");
        const tx = new Transaction({ feePayer: publicKey, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight });
        tx.add(...priorityFeeIxs(), ...ixs);
        const sim = await connection.simulateTransaction(tx);
        if (sim.value.err) {
          const logs = sim.value.logs ?? [];
          const err = Object.assign(new Error(JSON.stringify(sim.value.err)), { logs });
          throw err;
        }
        const signature = await sendTransaction(tx, connection, { preflightCommitment: "confirmed" });
        j.sent(signature);
        const conf = await connection.confirmTransaction({ signature, ...latest }, "confirmed");
        if (conf.value.err) throw new Error(JSON.stringify(conf.value.err));
        j.done();
        setStatus({ kind: "success", label, signature });
      } catch (e) {
        const message = describeError(e);
        j.failed(message);
        setStatus({ kind: "error", label, message });
      } finally {
        onDone?.();
      }
    },
    [connection, publicKey, sendTransaction, onDone],
  );

  const reset = useCallback(() => setStatus({ kind: "idle" }), []);
  return { status, send, reset, busy: status.kind === "pending" };
}
