export function isPromisedDeliveryAfterCreation(
  promisedDeliveryAt: string | null | undefined,
  createdAt: Date,
): boolean {
  if (promisedDeliveryAt === null || promisedDeliveryAt === undefined) return true;

  const promisedTime = Date.parse(promisedDeliveryAt);
  const creationTime = createdAt.getTime();
  return Number.isFinite(promisedTime) && Number.isFinite(creationTime) && promisedTime > creationTime;
}
