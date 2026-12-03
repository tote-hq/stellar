/**
 * Which chains a shopper can actually continue with, and the note the model
 * reads when the current one does not deliver. Día and Coto only. Jumbo,
 * Disco and Carrefour stay out of this decision.
 *
 * No imports: the chat tests load siblings by stripping types.
 */

export const CONNECTED_CHAINS = ['dia', 'coto'] as const;

export type ConnectedChain = (typeof CONNECTED_CHAINS)[number];

/** The other connected chain, or undefined when there is nowhere to go. */
export function nextConnectedChain(input: {
  current: string;
  undeliverable: boolean;
  cotoEnabled: boolean;
}): ConnectedChain | undefined {
  if (!input.undeliverable) return undefined;
  if (input.current === 'dia' && input.cotoEnabled) return 'coto';
  return undefined;
}

/**
 * Model-facing line appended to an undeliverable set_location result.
 * It does not say the assistant failed to place an order.
 */
export function noCoverageNote(input: {
  chain: string;
  postalCode: string;
  next: ConnectedChain | undefined;
}): string {
  const where = `${input.chain} has no coverage for postal code ${input.postalCode}.`;
  if (input.next === 'coto') {
    return (
      `${where} Continue with Coto: call choose_retailer with retailer coto. ` +
      'Do not offer another supermarket.'
    );
  }
  return `${where} There is no other connected chain.`;
}

/**
 * set_location(coto) never reaches the MCP server. The retailer enum rejects
 * it before the handler, which is the red "Ubicando la sucursal" row. Coto
 * records the chain with choose_retailer and does not need a location.
 */
export function cotoLocationCall(use: {
  id: string;
  name: string;
  input: unknown;
}):
  | {
      traced: false;
      result: { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };
    }
  | undefined {
  if (use.name !== 'set_location') return undefined;
  const retailer = (use.input as { retailer?: unknown } | null)?.retailer;
  if (retailer !== 'coto') return undefined;
  return {
    traced: false,
    result: {
      type: 'tool_result',
      tool_use_id: use.id,
      content:
        'Coto has no store location on this server. Call choose_retailer with retailer coto. Do not call set_location for Coto.',
    },
  };
}
