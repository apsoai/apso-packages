export interface FieldEncryptionField {
  readonly field: string;
  readonly blindIndex?: boolean;
}

export interface FieldEncryptionEntity {
  readonly tenantColumn: string;
  readonly fields: readonly FieldEncryptionField[];
}

/** Entity names map to TypeORM property names. */
export type FieldEncryptionManifest = Readonly<Record<string, FieldEncryptionEntity>>;
