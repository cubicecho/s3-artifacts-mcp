import { graphql } from '@/__generated__';

/** A document's move to another bucket, as every query and mutation that answers one selects it. */
export const MoveFields = graphql(`
  fragment MoveFields on Document {
    move {
      id
      state
      bytesCopied
      error
      toBucket {
        id
        name
      }
    }
  }
`);
