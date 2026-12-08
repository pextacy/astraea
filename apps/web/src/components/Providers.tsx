"use client";
// Connection + wallet providers. Wallets are discovered through the Wallet Standard (no adapter list).
import { useCallback, useMemo, type ReactNode } from "react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import type { Adapter, WalletError } from "@solana/wallet-adapter-base";
import { RPC_URL } from "@/lib/config";
import { CONNECTION_CONFIG } from "@/lib/rpcBatch";

export function Providers({ children }: { children: ReactNode }) {
  const wallets = useMemo<Adapter[]>(() => [], []);
  const onError = useCallback((e: WalletError) => {
    console.warn("[wallet]", e.name, e.message);
  }, []);
  return (
    <ConnectionProvider endpoint={RPC_URL} config={CONNECTION_CONFIG}>
      <WalletProvider wallets={wallets} autoConnect onError={onError}>
        <WalletModalProvider>{children}</WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
