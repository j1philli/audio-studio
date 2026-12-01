/** Only deliberate transactional feedback rejections carry this code. */
export class DeliveryRejection extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}
export const retiredKey = (episode: string, client: string, id: string) =>
  `review.retired:${JSON.stringify([episode, client, id])}`;
