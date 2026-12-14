import { isObject } from '../forum/forumPayloads';
import { requestQortal } from './qortalClient';

type Payment = { sender: string; recipient: string };

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
/** How long a payment that was not found is not looked up again. */
const MISSING_TTL_MS = 60_000;

const payments = new Map<string, Payment>();
const missingUntil = new Map<string, number>();

/** Finds the sender's payments. A payment never changes, so it is kept. */
const findPayments = async (sender: string, signatures: string[]) => {
  const wanted = new Set(
    signatures.filter(
      (signature) =>
        !payments.has(signature) &&
        (missingUntil.get(signature) ?? 0) < Date.now()
    )
  );

  for (let page = 0; page < MAX_PAGES && wanted.size > 0; page += 1) {
    const raw = await requestQortal<unknown>({
      action: 'SEARCH_TRANSACTIONS',
      txType: ['PAYMENT'],
      address: sender,
      confirmationStatus: 'BOTH',
      limit: PAGE_SIZE,
      offset: page * PAGE_SIZE,
      reverse: true,
    });
    const found = Array.isArray(raw) ? raw.filter(isObject) : [];
    found.forEach((item) => {
      if (
        item.type === 'PAYMENT' &&
        typeof item.signature === 'string' &&
        typeof item.creatorAddress === 'string' &&
        typeof item.recipient === 'string' &&
        Number(item.amount) > 0
      ) {
        payments.set(item.signature, {
          sender: item.creatorAddress,
          recipient: item.recipient,
        });
        wanted.delete(item.signature);
      }
    });
    if (found.length < PAGE_SIZE) {
      break;
    }
  }

  wanted.forEach((signature) =>
    missingUntil.set(signature, Date.now() + MISSING_TTL_MS)
  );
};

/** Returns the signatures that are real payments between the two wallets. */
export const verifyPayments = async (
  sender: string,
  claims: Array<{ signature: string; recipient: string }>
): Promise<Set<string>> => {
  await findPayments(
    sender,
    claims.map((claim) => claim.signature)
  );
  return new Set(
    claims
      .filter(({ signature, recipient }) => {
        const payment = payments.get(signature);
        return (
          payment?.sender === sender &&
          payment.recipient === recipient &&
          sender !== recipient
        );
      })
      .map((claim) => claim.signature)
  );
};
