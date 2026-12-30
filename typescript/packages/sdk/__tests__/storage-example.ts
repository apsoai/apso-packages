import { createClient } from '../src';

/** The browser usage example from issue #201, compiled by ts-jest through storage.test.ts. */
export async function example(apso: ReturnType<typeof createClient>, file: File) {
  const bucket = apso.storage.from('invoices')
  await bucket.upload('invoice.pdf', file)
  await bucket.list()
  await bucket.download('invoice.pdf')
  await bucket.createSignedUrl('invoice.pdf', 3600)
  await bucket.remove(['invoice.pdf'])
}
