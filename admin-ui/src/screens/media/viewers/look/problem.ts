// Why a file is not shown, in words for the person who opened it, when trying again would not help. Whatever else
// fails, the network above all, can be tried again.
export class NotShown extends Error {
  override name = 'NotShown';
}
