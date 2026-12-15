import {
  Address,
  Contract,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
  rpc as StellarRpc,
} from '@stellar/stellar-sdk'
import { type NetworkName, getNetworkConfig, getServer, getAllTokens } from '@/lib/stellar'
import { mockStore } from '@/lib/mock-data'
import type { CreateStreamInput, StreamData, StreamMetadata, TokenInfo } from '@/types/stream'
import { getWithdrawableAmount } from '@/lib/stream-utils'

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Wallet sign callback — must be set by WalletProvider before any write. */
let _signTransaction: ((xdr: string) => Promise<string>) | null = null

/**
 * Register the wallet's signing callback. Called by WalletProvider on connect;
 * every live write signs through it and throws `Wallet not connected` until it
 * is set. Mock mode never signs, so it does not need this.
 */
export function setSignTransaction(fn: (xdr: string) => Promise<string>) {
  _signTransaction = fn
}

async function signTx(xdrStr: string): Promise<string> {
  if (!_signTransaction) throw new Error('Wallet not connected')
  return _signTransaction(xdrStr)
}

const FEE_BUFFER = 1.15 // 15% above minimum to ensure inclusion

// ─── Retry / timeout ──────────────────────────────────────────────────────────

const REQUEST_TIMEOUT_MS = 30_000
const POLL_TIMEOUT_MS = 60_000
const SIMULATION_ACCOUNT = 'GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI'
const MAX_RETRIES = 3
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const

export function isRetryableError(err: unknown): boolean {
  if (err instanceof TypeError) return true // network failure
  if (err instanceof Error && (err.message.includes('503') || err.message.includes('429')))
    return true
  const status =
    (err as { status?: number })?.status ??
    (err as { response?: { status?: number } })?.response?.status
  return status === 429 || status === 503
}

export async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const res = await fetch(url, { ...init, signal: controller.signal })
      if (res.status !== 429 && res.status !== 503) return res
      lastErr = new Error(`HTTP ${res.status}`)
    } catch (err) {
      lastErr = err
    } finally {
      clearTimeout(timer)
    }
    if (attempt < MAX_RETRIES)
      await new Promise<void>((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]))
  }
  throw lastErr
}

export async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn()
    } catch (err) {
      lastErr = err
      if (!isRetryableError(err)) throw err
    }
    if (attempt < MAX_RETRIES)
      await new Promise<void>((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]))
  }
  throw lastErr
}

/** Build and simulate a contract call, returning the prepared tx and estimated fee. */
async function buildAndSimulate(
  network: NetworkName,
  method: string,
  args: xdr.ScVal[],
  signerAddress: string,
  contractAddress: string,
) {
  const config = getNetworkConfig(network)
  const server = getServer(network)
  const contract = new Contract(contractAddress)
  const account = await withRetry(() => server.getAccount(signerAddress))

  const tx = new TransactionBuilder(account, {
    fee: '100000',
    networkPassphrase: config.passphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(180)
    .build()

  const sim = await withRetry(() => server.simulateTransaction(tx))
  if (StellarRpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed: ${sim.error}`)
  }

  const successSim = sim as StellarRpc.Api.SimulateTransactionSuccessResponse
  const minFee = Number(successSim.minResourceFee ?? 0)
  const estimatedFee = Math.ceil(minFee * FEE_BUFFER)
  const prepared = StellarRpc.assembleTransaction(tx, sim).build()

  return { prepared, estimatedFee, minFee }
}

/**
 * Progress stages reported through `onStep` by live writes, in order. A write
 * that sends several transactions (e.g. approve + create) repeats the cycle
 * once per transaction. Mock mode never reports steps.
 */
export type TxStep = 'simulating' | 'signing' | 'submitting' | 'confirming'

/** Build, simulate, sign, and submit a contract call. Returns the transaction hash. */
async function invoke(
  network: NetworkName,
  method: string,
  args: xdr.ScVal[],
  signerAddress: string,
  contractAddress: string,
  onStep?: (step: TxStep) => void,
): Promise<string> {
  const config = getNetworkConfig(network)
  onStep?.('simulating')
  const { prepared } = await buildAndSimulate(network, method, args, signerAddress, contractAddress)
  onStep?.('signing')
  const signedXdr = await signTx(prepared.toXDR())
  onStep?.('submitting')
  // Submit the signed XDR directly via the RPC JSON-RPC endpoint.
  // We bypass TransactionBuilder.fromXDR because Freighter may return a
  // FeeBumpTransaction envelope (type 4) which fromXDR can't handle.
  const rpcResponse = await fetchWithRetry(config.rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'sendTransaction',
      params: { transaction: signedXdr },
    }),
  })
  const rpcJson = (await rpcResponse.json()) as {
    result?: { hash: string; status: string; errorResultXdr?: string }
    error?: { message: string }
  }

  if (rpcJson.error) {
    throw new Error(`Transaction failed: ${rpcJson.error.message}`)
  }

  const sendResult = rpcJson.result!
  if (sendResult.status === 'ERROR') {
    throw new Error(`Transaction failed: ${sendResult.errorResultXdr ?? 'unknown error'}`)
  }

  // Poll until finalized (max 60 s)
  const hash = sendResult.hash
  onStep?.('confirming')
  let pollStatus = 'PENDING'
  const pollDeadline = Date.now() + POLL_TIMEOUT_MS

  while (pollStatus !== 'SUCCESS' && pollStatus !== 'FAILED') {
    if (Date.now() >= pollDeadline) throw new Error('Transaction confirmation timed out after 60s')
    await new Promise<void>((r) => setTimeout(r, 2000))
    const pollRes = await fetchWithRetry(config.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getTransaction',
        params: { hash },
      }),
    })
    const pollJson = (await pollRes.json()) as {
      result?: { status: string; resultMetaXdr?: string }
      error?: { message: string }
    }
    if (pollJson.error) throw new Error(`Poll failed: ${pollJson.error.message}`)
    if (!pollJson.result) continue
    pollStatus = pollJson.result.status
  }

  if (pollStatus === 'FAILED') throw new Error('Transaction failed on-chain')

  return hash
}

/** Simulate a read-only call (no signing). */
async function query(
  network: NetworkName,
  method: string,
  args: xdr.ScVal[],
  contractAddress: string,
): Promise<xdr.ScVal> {
  const config = getNetworkConfig(network)
  const server = getServer(network)
  const contract = new Contract(contractAddress)
  // Use a dummy account for simulation reads
  const dummyKeypair = {
    accountId: () => SIMULATION_ACCOUNT,
    sequence: () => BigInt(0),
    incrementSequenceNumber: () => {},
  }
  const account = await withRetry(() => server.getAccount(dummyKeypair.accountId()))
  const tx = new TransactionBuilder(account, {
    fee: '100',
    networkPassphrase: config.passphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(10)
    .build()

  const sim = await withRetry(() => server.simulateTransaction(tx))
  if (StellarRpc.Api.isSimulationError(sim)) {
    throw new Error(`Query failed: ${sim.error}`)
  }
  return (
    (sim as StellarRpc.Api.SimulateTransactionSuccessResponse).result?.retval ?? xdr.ScVal.scvVoid()
  )
}

/** Map a contract Stream ScVal → StreamData. */
function scValToStreamData(network: NetworkName, val: xdr.ScVal): StreamData {
  const raw = scValToNative(val) as Record<string, unknown>

  const tokenAddress = String(raw.token)
  const knownTokens = getAllTokens(network)
  const knownToken = knownTokens.find((t) => t.address === tokenAddress)
  const token: TokenInfo = knownToken ?? {
    address: tokenAddress,
    symbol: 'UNK',
    decimals: 7,
  }

  return {
    id: String(raw.id),
    sender: String(raw.sender),
    recipient: String(raw.recipient),
    token,
    depositedAmount: BigInt(raw.deposited_amount as string | number),
    withdrawnAmount: BigInt(raw.withdrawn_amount as string | number),
    startTime: BigInt(raw.start_time as string | number),
    endTime: BigInt(raw.end_time as string | number),
    cliffTime: BigInt(raw.cliff_time as string | number),
    cliffAmount: BigInt(raw.cliff_amount as string | number),
    amountPerSecond: BigInt(raw.amount_per_second as string | number),
    linearAmount: BigInt(raw.linear_amount as string | number),
    duration: BigInt(raw.duration as string | number),
    cancelled: Boolean(raw.cancelled),
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Fee estimate in stroops: `minFee` is the simulated minimum resource fee,
 * `estimatedFee` adds a 15% buffer, and `estimatedFeeXlm` is `estimatedFee`
 * in XLM formatted to 4 decimals.
 */
export interface FeeEstimate {
  minFee: number
  estimatedFee: number
  estimatedFeeXlm: string
}

/**
 * Display-ready result of a dry-run `create_stream` simulation. When `success`
 * is `false`, the numeric fields are zeroed and `errorMessage` explains why.
 * `estimatedFeeUsd` uses a hard-coded XLM price, so it is only a rough guide.
 */
export interface SimulationPreview {
  success: boolean
  estimatedFeeXlm: string
  estimatedFeeUsd: string
  cpuInstructions: number
  memoryBytes: number
  errorMessage?: string
}

/** Run a dry-run simulation and return a structured preview for display. */
export async function simulateCreateStreamPreview(
  network: NetworkName,
  input: CreateStreamInput,
  sender: string,
): Promise<SimulationPreview> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    return {
      success: true,
      estimatedFeeXlm: '0.0115',
      estimatedFeeUsd: '~$0.001',
      cpuInstructions: 42_000,
      memoryBytes: 128,
    }
  }

  try {
    const server = getServer(network)
    const contract = new Contract(config.streamContractId)
    const account = await withRetry(() => server.getAccount(sender))

    const params = xdr.ScVal.scvMap(
      [
        ['cliff_amount', nativeToScVal(input.cliffAmount, { type: 'i128' })],
        ['cliff_time', nativeToScVal(input.cliffTime, { type: 'u64' })],
        ['end_time', nativeToScVal(input.endTime, { type: 'u64' })],
        ['recipient', new Address(input.recipient).toScVal()],
        ['start_time', nativeToScVal(input.startTime, { type: 'u64' })],
        ['token', new Address(input.token.address).toScVal()],
        ['total_amount', nativeToScVal(input.totalAmount, { type: 'i128' })],
      ].map(
        ([k, v]) =>
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol(k as string),
            val: v as xdr.ScVal,
          }),
      ),
    )

    const tx = new TransactionBuilder(account, {
      fee: '100000',
      networkPassphrase: config.passphrase,
    })
      .addOperation(contract.call('create_stream', new Address(sender).toScVal(), params))
      .setTimeout(180)
      .build()

    const sim = await withRetry(() => server.simulateTransaction(tx))

    if (StellarRpc.Api.isSimulationError(sim)) {
      return {
        success: false,
        estimatedFeeXlm: '0',
        estimatedFeeUsd: '—',
        cpuInstructions: 0,
        memoryBytes: 0,
        errorMessage: sim.error,
      }
    }

    const successSim = sim as StellarRpc.Api.SimulateTransactionSuccessResponse
    const minFee = Number(successSim.minResourceFee ?? 0)
    const estimatedFee = Math.ceil(minFee * FEE_BUFFER)
    const feeXlm = (estimatedFee / 1e7).toFixed(4)
    const feeUsd = `~$${((estimatedFee / 1e7) * 0.08).toFixed(4)}`
    const resources = successSim.transactionData.build().resources

    return {
      success: true,
      estimatedFeeXlm: feeXlm,
      estimatedFeeUsd: feeUsd,
      cpuInstructions: resources.instructions,
      memoryBytes: resources.diskReadBytes + resources.writeBytes,
    }
  } catch (err) {
    return {
      success: false,
      estimatedFeeXlm: '0',
      estimatedFeeUsd: '—',
      cpuInstructions: 0,
      memoryBytes: 0,
      errorMessage: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * Estimate the fee for the `create_stream` call by simulating it as `sender`.
 * Does not include the separate token `approve` transaction that
 * {@link createStream} also sends.
 *
 * Mock mode (no `streamContractId` configured for `network`): returns a fixed estimate without touching the network.
 * Live: throws if the account can't be loaded or the simulation fails.
 */
export async function estimateCreateStreamFee(
  network: NetworkName,
  input: CreateStreamInput,
  sender: string,
): Promise<FeeEstimate> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    return { minFee: 100000, estimatedFee: 115000, estimatedFeeXlm: '0.0115' }
  }

  const params = xdr.ScVal.scvMap(
    [
      ['cliff_amount', nativeToScVal(input.cliffAmount, { type: 'i128' })],
      ['cliff_time', nativeToScVal(input.cliffTime, { type: 'u64' })],
      ['end_time', nativeToScVal(input.endTime, { type: 'u64' })],
      ['recipient', new Address(input.recipient).toScVal()],
      ['start_time', nativeToScVal(input.startTime, { type: 'u64' })],
      ['token', new Address(input.token.address).toScVal()],
      ['total_amount', nativeToScVal(input.totalAmount, { type: 'i128' })],
    ].map(
      ([k, v]) =>
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol(k as string),
          val: v as xdr.ScVal,
        }),
    ),
  )

  const { minFee, estimatedFee } = await buildAndSimulate(
    network,
    'create_stream',
    [new Address(sender).toScVal(), params],
    sender,
    config.streamContractId,
  )

  return {
    minFee,
    estimatedFee,
    estimatedFeeXlm: (estimatedFee / 1e7).toFixed(4),
  }
}

export function buildCreateStreamInputScVal(input: CreateStreamInput): xdr.ScVal {
  return xdr.ScVal.scvMap(
    [
      ['recipient', new Address(input.recipient).toScVal()],
      ['token', new Address(input.token.address).toScVal()],
      ['total_amount', nativeToScVal(input.totalAmount, { type: 'i128' })],
      ['start_time', nativeToScVal(input.startTime, { type: 'u64' })],
      ['end_time', nativeToScVal(input.endTime, { type: 'u64' })],
      ['cliff_time', nativeToScVal(input.cliffTime, { type: 'u64' })],
      ['cliff_amount', nativeToScVal(input.cliffAmount, { type: 'i128' })],
    ].map(
      ([k, v]) =>
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol(k as string),
          val: v as xdr.ScVal,
        }),
    ),
  )
}

export function buildCreateStreamParamsScVal(input: CreateStreamInput): xdr.ScVal {
  return xdr.ScVal.scvMap(
    [
      ['cliff_amount', nativeToScVal(input.cliffAmount, { type: 'i128' })],
      ['cliff_time', nativeToScVal(input.cliffTime, { type: 'u64' })],
      ['end_time', nativeToScVal(input.endTime, { type: 'u64' })],
      ['recipient', new Address(input.recipient).toScVal()],
      ['start_time', nativeToScVal(input.startTime, { type: 'u64' })],
      ['token', new Address(input.token.address).toScVal()],
      ['total_amount', nativeToScVal(input.totalAmount, { type: 'i128' })],
    ].map(
      ([k, v]) =>
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol(k as string),
          val: v as xdr.ScVal,
        }),
    ),
  )
}

/**
 * Build the ScVal map for a `StreamMetadata` contract argument. Soroban
 * decodes a `#[contracttype] struct` passed as a map by field name, and
 * requires the entries sorted alphabetically by key — hence `category`,
 * `memo`, `name` in that order (not declaration order).
 */
export function buildStreamMetadataScVal(metadata: StreamMetadata): xdr.ScVal {
  return xdr.ScVal.scvMap(
    [
      ['category', nativeToScVal(metadata.category, { type: 'string' })],
      ['memo', nativeToScVal(metadata.memo, { type: 'string' })],
      ['name', nativeToScVal(metadata.name, { type: 'string' })],
    ].map(
      ([k, v]) =>
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol(k as string),
          val: v as xdr.ScVal,
        }),
    ),
  )
}

/**
 * Create a single stream funded by `sender` and return its ID.
 *
 * Live: sends two signed transactions — a token `approve` letting the stream
 * contract pull `totalAmount` (valid for ~500 ledgers), then `create_stream` —
 * so `onStep` cycles twice. The new ID is taken as the highest ID in the
 * sender's first 1000 sent streams, since the SDK can't decode the return
 * value; a concurrent creation by the same sender could race with this.
 * Throws on any simulation, signing, submission or confirmation failure.
 *
 * Mock mode (no `streamContractId` configured for `network`): waits ~700ms, adds the stream to the in-memory mock store and
 * returns its ID.
 */
export async function createStream(
  input: CreateStreamInput,
  sender: string,
  network: NetworkName = 'testnet',
  onStep?: (step: TxStep) => void,
): Promise<string> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    await new Promise((r) => setTimeout(r, 700))
    return mockStore.create(input, sender).id
  }

  // Step 1: approve the streaming contract to pull `totalAmount` from the sender.
  // The allowance needs to outlast the simulation ledger — set it to current + 500 ledgers.
  const server = getServer(network)
  const currentLedger = (await withRetry(() => server.getLatestLedger())).sequence
  const expirationLedger = currentLedger + 500

  await invoke(
    network,
    'approve',
    [
      new Address(sender).toScVal(), // from
      new Address(config.streamContractId).toScVal(), // spender
      nativeToScVal(input.totalAmount, { type: 'i128' }), // amount
      nativeToScVal(expirationLedger, { type: 'u32' }), // expiration_ledger
    ],
    sender,
    input.token.address, // invoke on the token contract, not the streaming contract
    onStep,
  )

  // Step 2: create the stream.
  const params = xdr.ScVal.scvMap(
    [
      ['cliff_amount', nativeToScVal(input.cliffAmount, { type: 'i128' })],
      ['cliff_time', nativeToScVal(input.cliffTime, { type: 'u64' })],
      ['end_time', nativeToScVal(input.endTime, { type: 'u64' })],
      ['recipient', new Address(input.recipient).toScVal()],
      ['start_time', nativeToScVal(input.startTime, { type: 'u64' })],
      ['token', new Address(input.token.address).toScVal()],
      ['total_amount', nativeToScVal(input.totalAmount, { type: 'i128' })],
    ].map(
      ([k, v]) =>
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol(k as string),
          val: v as xdr.ScVal,
        }),
    ),
  )

  await invoke(
    network,
    'create_stream',
    [new Address(sender).toScVal(), params],
    sender,
    config.streamContractId,
    onStep,
  )

  // SDK v13 can't parse TransactionMetaV4 (protocol 22+) so returnValue is void.
  // Instead, query the sender's stream list and return the highest ID — that's the new stream.
  const sentResult = await query(
    network,
    'get_sent_streams',
    [
      new Address(sender).toScVal(),
      nativeToScVal(0, { type: 'u32' }),
      nativeToScVal(1000, { type: 'u32' }),
    ],
    config.streamContractId,
  )
  const ids = scValToNative(sentResult) as bigint[]
  if (!ids || ids.length === 0) throw new Error('Stream created but could not retrieve ID')
  const newId = ids.reduce((a, b) => (a > b ? a : b))
  return String(newId)
}

/**
 * Create several streams in one `create_streams_batch` call and return their
 * IDs in ascending order. Throws if `inputs` is empty.
 *
 * Live: sends one `approve` per distinct token (summing the amounts for that
 * token), then the batch call. The returned IDs are the `inputs.length`
 * highest IDs in the sender's first 1000 sent streams, so the same race
 * caveat as {@link createStream} applies.
 *
 * Mock mode (no `streamContractId` configured for `network`): adds each stream to the in-memory mock store immediately (no delay).
 */
export async function createStreamsBatch(
  inputs: CreateStreamInput[],
  sender: string,
  network: NetworkName = 'testnet',
  onStep?: (step: TxStep) => void,
): Promise<string[]> {
  if (inputs.length === 0) throw new Error('No streams to create')

  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    return inputs.map((input) => mockStore.create(input, sender).id)
  }

  const server = getServer(network)
  const currentLedger = (await withRetry(() => server.getLatestLedger())).sequence
  const expirationLedger = currentLedger + 500

  const approvalsByToken = new Map<string, bigint>()
  for (const input of inputs) {
    const current = approvalsByToken.get(input.token.address) ?? 0n
    approvalsByToken.set(input.token.address, current + input.totalAmount)
  }

  for (const [tokenAddress, totalAmount] of approvalsByToken.entries()) {
    await invoke(
      network,
      'approve',
      [
        new Address(sender).toScVal(),
        new Address(config.streamContractId).toScVal(),
        nativeToScVal(totalAmount, { type: 'i128' }),
        nativeToScVal(expirationLedger, { type: 'u32' }),
      ],
      sender,
      tokenAddress,
      onStep,
    )
  }

  const params = xdr.ScVal.scvVec(inputs.map(buildCreateStreamInputScVal))

  await invoke(
    network,
    'create_streams_batch',
    [new Address(sender).toScVal(), params],
    sender,
    config.streamContractId,
    onStep,
  )

  const sentResult = await query(
    network,
    'get_sent_streams',
    [
      new Address(sender).toScVal(),
      nativeToScVal(0, { type: 'u32' }),
      nativeToScVal(1000, { type: 'u32' }),
    ],
    config.streamContractId,
  )
  const ids = scValToNative(sentResult) as bigint[]
  if (!ids || ids.length < inputs.length) {
    throw new Error('Streams created but could not retrieve IDs')
  }

  const createdIds = [...ids]
    .sort((a, b) => Number(a - b))
    .slice(-inputs.length)
    .map((id) => String(id))

  return createdIds
}

/**
 * Withdraw `amount` (in the token's base units) from stream `id`.
 *
 * Live: fetches the stream first and signs as its recipient; throws
 * `Stream not found` if it can't be loaded. Returns the transaction hash.
 *
 * Mock mode (no `streamContractId` configured for `network`): waits ~700ms, updates the mock store and returns `null`.
 */
export async function withdrawFromStream(
  id: string,
  amount: bigint,
  network: NetworkName = 'testnet',
  onStep?: (step: TxStep) => void,
): Promise<string | null> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    await new Promise((r) => setTimeout(r, 700))
    mockStore.withdraw(id, amount)
    return null
  }
  const stream = await fetchStream(network, id)
  if (!stream) throw new Error('Stream not found')

  return invoke(
    network,
    'withdraw',
    [nativeToScVal(BigInt(id), { type: 'u64' }), nativeToScVal(amount, { type: 'i128' })],
    stream.recipient,
    config.streamContractId,
    onStep,
  )
}

/**
 * Withdraw everything currently available from stream `id` — "withdraw all" /
 * auto-withdraw's `withdrawMax` wrapper around {@link withdrawFromStream}.
 *
 * Fetches the stream fresh and computes the withdrawable amount from that
 * just-fetched snapshot, rather than reusing a value a caller computed
 * earlier (e.g. at render time, or earlier in a batch loop). That earlier
 * value is always a little stale by the time the transaction is built —
 * more unlocks on-chain in the meantime — which left dust behind on every
 * "withdraw all" (#1146). Resolves to `null` with no transaction when
 * nothing is withdrawable.
 */
export async function withdrawMaxFromStream(
  id: string,
  network: NetworkName = 'testnet',
  onStep?: (step: TxStep) => void,
): Promise<string | null> {
  const stream = await fetchStream(network, id)
  if (!stream) throw new Error('Stream not found')

  const amount = getWithdrawableAmount(stream)
  if (amount <= 0n) return null

  return withdrawFromStream(id, amount, network, onStep)
}

/**
 * Cancel stream `id`: funds unlocked so far go to the recipient and the
 * still-locked remainder is refunded to the sender.
 *
 * Live: fetches the stream first and signs as its sender; throws
 * `Stream not found` if it can't be loaded. Returns the transaction hash.
 *
 * Mock mode (no `streamContractId` configured for `network`): waits ~700ms, marks the stream cancelled in the mock store and
 * returns `null`.
 */
export async function cancelStream(
  id: string,
  network: NetworkName = 'testnet',
  onStep?: (step: TxStep) => void,
): Promise<string | null> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    await new Promise((r) => setTimeout(r, 700))
    mockStore.cancel(id)
    return null
  }
  const stream = await fetchStream(network, id)
  if (!stream) throw new Error('Stream not found')

  return invoke(
    network,
    'cancel',
    [nativeToScVal(BigInt(id), { type: 'u64' })],
    stream.sender,
    config.streamContractId,
    onStep,
  )
}

/**
 * Set (or replace) the withdrawal delegate for stream `id` (ADR-008). While a
 * delegate is set, only the delegate — not the recipient directly — can call
 * `withdraw`; the recipient calls {@link removeDelegateForStream} to regain
 * direct access. Only the stream's recipient can call this; the contract
 * also rejects `delegate` equal to the recipient and cancelled streams.
 *
 * Live: fetches the stream first and signs as its recipient; throws
 * `Stream not found` if it can't be loaded. Returns the transaction hash.
 *
 * Mock mode (no `streamContractId` configured for `network`): waits ~700ms, records the delegate in the mock store and
 * returns `null`.
 */
export async function setDelegateForStream(
  id: string,
  delegate: string,
  network: NetworkName = 'testnet',
  onStep?: (step: TxStep) => void,
): Promise<string | null> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    await new Promise((r) => setTimeout(r, 700))
    mockStore.setDelegate(id, delegate)
    return null
  }
  const stream = await fetchStream(network, id)
  if (!stream) throw new Error('Stream not found')

  return invoke(
    network,
    'set_delegate',
    [nativeToScVal(BigInt(id), { type: 'u64' }), new Address(delegate).toScVal()],
    stream.recipient,
    config.streamContractId,
    onStep,
  )
}

/**
 * Add `amount` (in the token's base units) to stream `id`'s deposit, signed
 * by `address` (must be the stream's sender, same as `top_up`'s
 * `require_auth`).
 *
 * Live: fetches the stream first to find its token; throws `Stream not
 * found` if it can't be loaded. Sends two signed transactions — a token
 * `approve` letting the stream contract pull `amount` (valid for ~500
 * ledgers), then `top_up` — so `onStep` cycles twice, mirroring
 * {@link createStream}. Returns the transaction hash of the `top_up` call.
 *
 * Mock mode (no `streamContractId` configured for `network`): waits ~700ms, adds `amount` to the stream's deposit in the
 * mock store and returns `null`.
 */
export async function topUpStream(
  id: string,
  amount: bigint,
  address: string,
  network: NetworkName = 'testnet',
  onStep?: (step: TxStep) => void,
): Promise<string | null> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    await new Promise((r) => setTimeout(r, 700))
    mockStore.topUp(id, amount)
    return null
  }

  const stream = await fetchStream(network, id)
  if (!stream) throw new Error('Stream not found')

  // Step 1: approve the streaming contract to pull `amount` from `address`.
  // The allowance needs to outlast the simulation ledger — set it to current + 500 ledgers.
  const server = getServer(network)
  const currentLedger = (await withRetry(() => server.getLatestLedger())).sequence
  const expirationLedger = currentLedger + 500

  await invoke(
    network,
    'approve',
    [
      new Address(address).toScVal(), // from
      new Address(config.streamContractId).toScVal(), // spender
      nativeToScVal(amount, { type: 'i128' }), // amount
      nativeToScVal(expirationLedger, { type: 'u32' }), // expiration_ledger
    ],
    address,
    stream.token.address, // invoke on the token contract, not the streaming contract
    onStep,
  )

  // Step 2: top up the stream.
  return invoke(
    network,
    'top_up',
    [nativeToScVal(BigInt(id), { type: 'u64' }), nativeToScVal(amount, { type: 'i128' })],
    address,
    config.streamContractId,
    onStep,
  )
}

/**
 * Whether the streaming contract is currently paused by its admin. Frontends
 * poll this to warn users and disable writes before a transaction fails
 * on-chain with `ContractPaused` (code 16).
 *
 * Mock mode (no `streamContractId` configured for `network`): always returns
 * `false` — the mock store has no pause concept.
 *
 * Never throws: an RPC/network failure is treated the same as "not paused"
 * so a transient outage doesn't surface a misleading pause banner — the
 * actual write attempt will still fail with its own, more specific error.
 *
 * # Issue \#1144
 */
export async function isPaused(network: NetworkName = 'testnet'): Promise<boolean> {
  const config = getNetworkConfig(network)
  if (!config.streamContractId) return false

  try {
    const result = await query(network, 'is_paused', [], config.streamContractId)
    return Boolean(scValToNative(result))
  } catch {
    return false
  }
}

/**
 * Update a stream's metadata (name, category, memo). Unlike at creation, the
 * sender may call this at any time for the life of the stream.
 *
 * Live: fetches the stream first and signs as its sender; throws
 * `Stream not found` if it can't be loaded. Returns the transaction hash.
 *
 * Mock mode (no `streamContractId` configured for `network`): waits ~500ms, updates the metadata in the mock store and
 * returns `null`.
 *
 * # Issue \#1143
 */
export async function updateStreamMetadata(
  id: string,
  metadata: StreamMetadata,
  network: NetworkName = 'testnet',
  onStep?: (step: TxStep) => void,
): Promise<string | null> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    await new Promise((r) => setTimeout(r, 500))
    mockStore.updateMetadata(id, metadata)
    return null
  }
  const stream = await fetchStream(network, id)
  if (!stream) throw new Error('Stream not found')

  return invoke(
    network,
    'update_stream_metadata',
    [nativeToScVal(BigInt(id), { type: 'u64' }), buildStreamMetadataScVal(metadata)],
    stream.sender,
    config.streamContractId,
    onStep,
  )
}

/**
 * Remove the withdrawal delegate for stream `id`, restoring the recipient's
 * direct withdrawal access (ADR-008). Only the stream's recipient can call
 * this.
 *
 * Live: fetches the stream first and signs as its recipient; throws
 * `Stream not found` if it can't be loaded. Returns the transaction hash.
 *
 * Mock mode (no `streamContractId` configured for `network`): waits ~700ms, clears the mock store entry and returns
 * `null`.
 */
export async function removeDelegateForStream(
  id: string,
  network: NetworkName = 'testnet',
  onStep?: (step: TxStep) => void,
): Promise<string | null> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    await new Promise((r) => setTimeout(r, 700))
    mockStore.removeDelegate(id)
    return null
  }
  const stream = await fetchStream(network, id)
  if (!stream) throw new Error('Stream not found')

  return invoke(
    network,
    'remove_delegate',
    [nativeToScVal(BigInt(id), { type: 'u64' })],
    stream.recipient,
    config.streamContractId,
    onStep,
  )
}

/**
 * Transfer stream `id` to `newRecipient`. Only the current recipient may
 * call this; the contract clears any registered delegate as a side effect
 * of the transfer, since a delegate authorized by the old recipient should
 * not retain withdrawal rights over the new one's funds.
 *
 * Live: fetches the stream first and signs as its current recipient; throws
 * `Stream not found` if it can't be loaded. Returns the transaction hash.
 *
 * Mock mode (no `streamContractId` configured for `network`): waits ~700ms, reassigns the recipient in the mock store and
 * returns `null`.
 *
 * # Issue \#1138
 */
export async function transferStream(
  id: string,
  newRecipient: string,
  address: string,
  network: NetworkName = 'testnet',
  onStep?: (step: TxStep) => void,
): Promise<string | null> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    await new Promise((r) => setTimeout(r, 700))
    mockStore.transfer(id, newRecipient)
    return null
  }
  const stream = await fetchStream(network, id)
  if (!stream) throw new Error('Stream not found')

  return invoke(
    network,
    'transfer_stream',
    [nativeToScVal(BigInt(id), { type: 'u64' }), new Address(newRecipient).toScVal()],
    address,
    config.streamContractId,
    onStep,
  )
}

/**
 * Partially cancel stream `id`: reclaims `amount` of the still-locked
 * (unvested) balance back to the sender while leaving the stream active.
 *
 * Live: fetches the stream first and signs as its sender; throws
 * `Stream not found` if it can't be loaded. Returns the transaction hash.
 *
 * Mock mode (no `streamContractId` configured for `network`): waits ~700ms, updates the mock store and returns `null`.
 */
export async function partialCancelStream(
  id: string,
  amount: bigint,
  network: NetworkName = 'testnet',
  onStep?: (step: TxStep) => void,
): Promise<string | null> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    await new Promise((r) => setTimeout(r, 700))
    mockStore.partialCancel(id, amount)
    return null
  }
  const stream = await fetchStream(network, id)
  if (!stream) throw new Error('Stream not found')

  return invoke(
    network,
    'partial_cancel',
    [nativeToScVal(BigInt(id), { type: 'u64' }), nativeToScVal(amount, { type: 'i128' })],
    stream.sender,
    config.streamContractId,
    onStep,
  )
}

/**
 * Read the withdrawal delegate registered for stream `id`, if any (ADR-008).
 * Read-only — no signing required.
 *
 * Mock mode (no `streamContractId` configured for `network`): reads the mock store.
 *
 * Live: returns `null` on any failure (bad ID, RPC error) — never throws.
 */
export async function getStreamDelegate(
  id: string,
  network: NetworkName = 'testnet',
): Promise<string | null> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) return mockStore.getDelegate(id)

  try {
    const result = await query(
      network,
      'get_delegate',
      [nativeToScVal(BigInt(id), { type: 'u64' })],
      config.streamContractId,
    )
    const native = scValToNative(result) as string | null | undefined
    return native ?? null
  } catch {
    return null
  }
}

/**
 * Look up a token contract's `symbol` and `decimals` via read-only simulation.
 *
 * Always queries the network, even in mock mode. Returns `null` on any
 * failure (bad address, not a token contract, RPC error) — it never throws.
 */
export async function getTokenMetadata(
  tokenAddress: string,
  network: NetworkName = 'testnet',
): Promise<TokenInfo | null> {
  try {
    const config = getNetworkConfig(network)
    const server = getServer(network)
    const contract = new Contract(tokenAddress)
    const dummyAccount = await withRetry(() => server.getAccount(SIMULATION_ACCOUNT))

    const buildSimTx = (method: string) => {
      const tx = new TransactionBuilder(dummyAccount, {
        fee: '100',
        networkPassphrase: config.passphrase,
      })
        .addOperation(contract.call(method))
        .setTimeout(10)
        .build()
      return withRetry(() => server.simulateTransaction(tx))
    }

    const [symSim, decSim] = await Promise.all([buildSimTx('symbol'), buildSimTx('decimals')])

    if (StellarRpc.Api.isSimulationError(symSim) || StellarRpc.Api.isSimulationError(decSim)) {
      return null
    }

    const symResult = (symSim as StellarRpc.Api.SimulateTransactionSuccessResponse).result?.retval
    const decResult = (decSim as StellarRpc.Api.SimulateTransactionSuccessResponse).result?.retval

    if (!symResult || !decResult) return null

    const symbol = scValToNative(symResult) as string
    const decimals = Number(scValToNative(decResult))

    return { address: tokenAddress, symbol, decimals }
  } catch {
    return null
  }
}

/**
 * `accountAddress`'s balance of `tokenAddress`, in base units.
 *
 * Live: returns `0n` on any failure (simulation error, RPC error, missing
 * trustline), so an error is indistinguishable from an empty balance.
 *
 * Mock mode (no `streamContractId` configured for `network`): always returns 1,000,000 whole units (at 7 decimals).
 */
export async function getTokenBalance(
  tokenAddress: string,
  accountAddress: string,
  network: NetworkName = 'testnet',
): Promise<bigint> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) return BigInt(1_000_000_0000000) // 1,000,000 units mock

  try {
    const server = getServer(network)
    const contract = new Contract(tokenAddress)
    const account = await withRetry(() => server.getAccount(SIMULATION_ACCOUNT))
    const tx = new TransactionBuilder(account, {
      fee: '100',
      networkPassphrase: config.passphrase,
    })
      .addOperation(contract.call('balance', new Address(accountAddress).toScVal()))
      .setTimeout(10)
      .build()

    const sim = await withRetry(() => server.simulateTransaction(tx))
    if (StellarRpc.Api.isSimulationError(sim)) return 0n
    const retval = (sim as StellarRpc.Api.SimulateTransactionSuccessResponse).result?.retval
    if (!retval) return 0n
    return BigInt(scValToNative(retval) as string | number)
  } catch {
    return 0n
  }
}

/**
 * Extend stream `id`'s on-chain storage TTL via `bump_stream`, signed by
 * `signerAddress`, so its data doesn't get archived. Throws on failure.
 *
 * Mock mode (no `streamContractId` configured for `network`): no-op.
 */
export async function bumpStreamTtl(
  network: NetworkName,
  id: string,
  signerAddress: string,
): Promise<void> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) return

  await invoke(
    network,
    'bump_stream',
    [nativeToScVal(BigInt(id), { type: 'u64' })],
    signerAddress,
    config.streamContractId,
  )
}

/**
 * Load a single stream by ID. Tokens not in the known-token list for
 * `network` come back with symbol `UNK` and 7 decimals.
 *
 * Returns `null` if the stream doesn't exist or the query fails for any
 * reason (live) — it never throws.
 *
 * Mock mode (no `streamContractId` configured for `network`): reads from the in-memory mock store.
 */
export async function fetchStream(network: NetworkName, id: string): Promise<StreamData | null> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) return mockStore.getById(id) ?? null

  try {
    const result = await query(
      network,
      'get_stream',
      [nativeToScVal(BigInt(id), { type: 'u64' })],
      config.streamContractId,
    )
    return scValToStreamData(network, result)
  } catch {
    return null
  }
}

/**
 * Load every stream where `address` is the sender or the recipient (the first
 * 1000 of each), de-duplicated so self-streams appear once.
 *
 * Live: throws if the ID-list queries fail; individual streams that fail to
 * load are silently dropped from the result. Archived streams are not
 * included — see {@link fetchArchivedSentStreamIds}.
 *
 * Mock mode (no `streamContractId` configured for `network`): filters the in-memory mock store.
 */
export async function fetchStreamsForAddress(
  network: NetworkName,
  address: string,
): Promise<StreamData[]> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    return mockStore.getAll().filter((s) => s.sender === address || s.recipient === address)
  }

  const [sentIds, receivedIds] = await Promise.all([
    query(
      network,
      'get_sent_streams',
      [
        new Address(address).toScVal(),
        nativeToScVal(0, { type: 'u32' }),
        nativeToScVal(1000, { type: 'u32' }),
      ],
      config.streamContractId,
    ),
    query(
      network,
      'get_received_streams',
      [
        new Address(address).toScVal(),
        nativeToScVal(0, { type: 'u32' }),
        nativeToScVal(1000, { type: 'u32' }),
      ],
      config.streamContractId,
    ),
  ])

  const allIds = [
    ...(scValToNative(sentIds) as bigint[]),
    ...(scValToNative(receivedIds) as bigint[]),
  ]
  // Deduplicate (self-streams appear in both)
  const unique = [...new Set(allIds.map(String))]

  const streams = await Promise.all(unique.map((id) => fetchStream(network, id)))
  return streams.filter((s): s is StreamData => s !== null)
}

/**
 * Issue #688: paginated archived (cancelled/fully-withdrawn) stream IDs where
 * `address` is the sender, mirroring the contract's `get_archived_sent_streams`.
 */
export async function fetchArchivedSentStreamIds(
  network: NetworkName,
  address: string,
  offset = 0,
  limit = 100,
): Promise<string[]> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    return mockStore
      .getArchived(address)
      .filter((s) => s.sender === address)
      .map((s) => s.id)
  }

  const result = await query(
    network,
    'get_archived_sent_streams',
    [
      new Address(address).toScVal(),
      nativeToScVal(offset, { type: 'u32' }),
      nativeToScVal(limit, { type: 'u32' }),
    ],
    config.streamContractId,
  )
  return (scValToNative(result) as bigint[]).map(String)
}

/**
 * Issue #688: paginated archived (cancelled/fully-withdrawn) stream IDs where
 * `address` is the recipient, mirroring the contract's
 * `get_archived_received_streams`.
 */
export async function fetchArchivedReceivedStreamIds(
  network: NetworkName,
  address: string,
  offset = 0,
  limit = 100,
): Promise<string[]> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    return mockStore
      .getArchived(address)
      .filter((s) => s.recipient === address)
      .map((s) => s.id)
  }

  const result = await query(
    network,
    'get_archived_received_streams',
    [
      new Address(address).toScVal(),
      nativeToScVal(offset, { type: 'u32' }),
      nativeToScVal(limit, { type: 'u32' }),
    ],
    config.streamContractId,
  )
  return (scValToNative(result) as bigint[]).map(String)
}

/**
 * Issue #689: permanently remove a completed/cancelled stream's on-chain data
 * via the contract's `cleanup_stream`. Either the sender or recipient may call
 * this once the stream is cancelled or fully withdrawn past `end_time`.
 */
export async function cleanupStream(
  id: string,
  callerAddress: string,
  network: NetworkName = 'testnet',
  onStep?: (step: TxStep) => void,
): Promise<string | null> {
  const config = getNetworkConfig(network)
  const isMockMode = !config.streamContractId

  if (isMockMode) {
    await new Promise((r) => setTimeout(r, 500))
    mockStore.cleanup(id)
    return null
  }

  return invoke(
    network,
    'cleanup_stream',
    [new Address(callerAddress).toScVal(), nativeToScVal(BigInt(id), { type: 'u64' })],
    callerAddress,
    config.streamContractId,
    onStep,
  )
}
