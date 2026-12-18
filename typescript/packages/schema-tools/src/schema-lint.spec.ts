import { fixSchema, formatLintReport, lintSchema, rules, Schema, SchemaEntity, SchemaField } from "./index";
import namingCases from "./fixtures/codegen-naming-cases.json";

const errors = (schema: Schema) => lintSchema(schema).issues.filter((i) => i.severity === "error");
const rulesHit = (schema: Schema) => lintSchema(schema).issues.map((i) => i.rule);
const entity = (name: string, fields: SchemaField[] = [{ name: "label", type: "text" }]): SchemaEntity =>
  ({ name, created_at: true, updated_at: true, fields });

// Canonical codegen naming cases, ported from the client
// (tests/fixtures/codegen-naming-cases.json) and the CLI
// (test/fixtures/codegen-naming-cases.json), which held identical copies.
describe("codegen naming cases", () => {
  for (const c of namingCases.cases) {
    test(c.name, () => {
      const found = errors(c.schema as unknown as Schema);
      if (!c.error) return expect(found).toEqual([]);
      expect(found[0]).toMatchObject({ rule: c.error.code, entity: c.error.entity, ...("field" in c.error ? { field: c.error.field } : {}) });
    });
  }

  test("every fixable naming case lints clean after fixSchema, keeping entities and relationships", () => {
    for (const c of namingCases.cases) {
      const schema = c.schema as unknown as Schema;
      const { schema: fixed } = fixSchema(schema);
      if (c.error?.code === "DUPLICATE_ENTITY_NAME" || c.error?.code === "ENTITY_TABLE_COLLISION") continue; // not auto-fixable by design
      expect(errors(fixed)).toEqual([]);
      expect(fixed.entities).toHaveLength(schema.entities.length);
      expect(fixed.relationships).toHaveLength(schema.relationships!.length);
    }
  });

  test("the service 4720 collision is renamed to notes_text", () => {
    const { schema, applied } = fixSchema(namingCases.cases[0].schema as unknown as Schema);
    expect(schema.entities[0].fields!.map((f) => f.name)).toEqual(["notes_text"]);
    expect(applied.map((i) => i.rule)).toEqual(["FIELD_RELATIONSHIP_COLLISION"]);
  });
});

describe("error rules", () => {
  test("RESERVED_ENTITY_NAME: library imports and TS keywords, renamed with relationships", () => {
    const schema: Schema = {
      entities: [entity("Module"), entity("Course")],
      relationships: [{ from: "Module", to: "Course", type: "ManyToOne" }],
    };
    expect(rulesHit(schema)).toContain("RESERVED_ENTITY_NAME");
    const { schema: fixed } = fixSchema(schema);
    expect(fixed.entities[0].name).toBe("ModuleRecord");
    expect(fixed.relationships![0].from).toBe("ModuleRecord");
    expect(rulesHit({ entities: [entity("class")] })).toContain("RESERVED_ENTITY_NAME");
  });

  test("INVALID_ENTITY_NAME fixes to PascalCase and updates relationships", () => {
    const schema: Schema = {
      entities: [entity("Line Item"), entity("Order1")],
      relationships: [{ from: "Line Item", to: "Order1", type: "ManyToOne" }],
    };
    const { schema: fixed } = fixSchema(schema);
    expect(fixed.entities[0].name).toBe("LineItem");
    expect(fixed.relationships![0].from).toBe("LineItem");
  });

  test("UNKNOWN_FIELD_TYPE: aliases fix, CLI spellings pass, unknown types stay errors", () => {
    const schema: Schema = {
      entities: [
        entity("Thing", [
          { name: "count", type: "number" },
          { name: "price", type: "double precision" },
          { name: "seen", type: "DateTime" },
          { name: "shape", type: "hologram" },
        ]),
      ],
    };
    const found = errors(schema).filter((i) => i.rule === "UNKNOWN_FIELD_TYPE");
    expect(found.map((i) => [i.field, i.fixable])).toEqual([["count", true], ["shape", false]]);
    expect(fixSchema(schema).schema.entities[0].fields![0].type).toBe("integer");
  });

  test("ENUM_WITHOUT_VALUES converts to text", () => {
    const schema: Schema = { entities: [entity("Task", [{ name: "status", type: "enum", values: [], default: "x" }])] };
    expect(rulesHit(schema)).toContain("ENUM_WITHOUT_VALUES");
    expect(fixSchema(schema).schema.entities[0].fields![0]).toEqual({ name: "status", type: "text" });
  });

  test("RELATIONSHIP_INVALID_TYPE and RELATIONSHIP_MISSING_ENTITY fix obvious typos only", () => {
    const schema: Schema = {
      entities: [entity("Note"), entity("Contact")],
      relationships: [
        { from: "Note", to: "contact", type: "many-to-one" },
        { from: "Note", to: "Ghost", type: "ManyToOne" },
      ],
    };
    const found = errors(schema);
    expect(found.map((i) => [i.rule, i.fixable])).toEqual([
      ["RELATIONSHIP_INVALID_TYPE", true],
      ["RELATIONSHIP_MISSING_ENTITY", true],
      ["RELATIONSHIP_MISSING_ENTITY", false],
    ]);
    const { schema: fixed } = fixSchema(schema);
    expect(fixed.relationships).toEqual([
      { from: "Note", to: "Contact", type: "ManyToOne" },
      { from: "Note", to: "Ghost", type: "ManyToOne" },
    ]);
  });

  test("FOREIGN_KEY_FIELD_DUPLICATE: a contactId field next to Note ManyToOne Contact is removed", () => {
    const schema: Schema = {
      entities: [entity("Note", [{ name: "body", type: "text" }, { name: "contactId", type: "integer" }]), entity("Contact")],
      relationships: [{ from: "Note", to: "Contact", type: "ManyToOne" }],
    };
    expect(errors(schema).map((i) => i.rule)).toEqual(["FOREIGN_KEY_FIELD_DUPLICATE"]);
    expect(fixSchema(schema).schema.entities[0].fields!.map((f) => f.name)).toEqual(["body"]);
    // to_name changes the generated column
    schema.relationships![0].to_name = "owner";
    expect(errors(schema)).toEqual([]);
  });

  test("FIELD_RELATIONSHIP_COLLISION keeps indexes and uniques in sync and avoids taken names", () => {
    const schema: Schema = {
      entities: [
        {
          ...entity("Contact", [{ name: "notes", type: "integer" }, { name: "notes_value", type: "text" }]),
          indexes: [{ fields: ["notes"] }],
          uniques: [{ fields: ["notes", "notes_value"] }],
        },
        entity("Note"),
      ],
      relationships: [{ from: "Note", to: "Contact", type: "ManyToOne" }],
    };
    const fixed = fixSchema(schema).schema.entities[0];
    expect(fixed.fields!.map((f) => f.name)).toEqual(["notes_value2", "notes_value"]);
    expect(fixed.indexes![0].fields).toEqual(["notes_value2"]);
    expect(fixed.uniques![0].fields).toEqual(["notes_value2", "notes_value"]);
  });

  test("RELATIONSHIP_PROPERTY_CLASH is fixed with a to_name on the declaring side", () => {
    const { schema } = fixSchema(namingCases.cases[4].schema as unknown as Schema);
    expect(schema.relationships![1].to_name).toBe("ownerTeam");
  });

  test("INDEX_UNKNOWN_FIELD allows generated columns and never drops an unknown one", () => {
    const schema: Schema = {
      entities: [
        { ...entity("Note"), indexes: [{ fields: ["contactId", "created_at"] }, { fields: ["ghost"] }, {} as never], uniques: [{ fields: ["label", "nope"] }] },
        entity("Contact"),
      ],
      relationships: [{ from: "Note", to: "Contact", type: "ManyToOne" }],
    };
    expect(errors(schema).map((i) => [i.rule, i.field, i.fixable])).toEqual([
      ["INDEX_UNKNOWN_FIELD", "ghost", false],
      ["INDEX_UNKNOWN_FIELD", undefined, true],
      ["INDEX_UNKNOWN_FIELD", "nope", false],
    ]);
    // Only the entry with no fields at all is removed; the others keep every column.
    const fixed = fixSchema(schema).schema.entities[0];
    expect(fixed.indexes).toEqual([{ fields: ["contactId", "created_at"] }, { fields: ["ghost"] }]);
    expect(fixed.uniques).toEqual([{ fields: ["label", "nope"] }]);
  });

  // apsoai/cli#244: the fix once turned unique(organization_id, patient_id)
  // into unique(organization_id), one enrollment per organization.
  test("INDEX_UNKNOWN_FIELD fix rewrites a foreign key column to its property and keeps every column", () => {
    const schema: Schema = {
      entities: [
        {
          ...entity("Enrollment"),
          fields: [{ name: "performance_year", type: "integer" }],
          uniques: [{ fields: ["organization_id", "patient_id"] }, { fields: ["patient_id", "performanceYear"] }],
          indexes: [{ fields: ["organization_id", "ghost"] }],
        },
        entity("Organization"),
        entity("Patient"),
      ],
      relationships: [
        { from: "Enrollment", to: "Organization", type: "ManyToOne" },
        { from: "Enrollment", to: "Patient", type: "ManyToOne" },
      ],
    };
    const fixed = fixSchema(schema).schema.entities[0];
    expect(fixed.uniques).toEqual([{ fields: ["organizationId", "patientId"] }, { fields: ["patientId", "performance_year"] }]);
    // One name cannot be resolved, so the whole entry is left for the author.
    expect(fixed.indexes).toEqual([{ fields: ["organization_id", "ghost"] }]);
    expect(errors(fixSchema(schema).schema).map((i) => [i.rule, i.field, i.fixable])).toEqual([["INDEX_UNKNOWN_FIELD", "organization_id", false]]);
  });

  test("INDEX_UNKNOWN_FIELD knows a foreign key's joinColumnName", () => {
    const schema: Schema = {
      entities: [
        { ...entity("Enrollment"), uniques: [{ fields: ["patient_id", "label"] }] },
        { ...entity("Patient"), indexes: [{ fields: ["patient_id"] }] },
        { ...entity("Profile"), indexes: [{ fields: ["patient_fk"] }] },
      ],
      relationships: [
        { from: "Enrollment", to: "Patient", type: "ManyToOne", joinColumnName: "patient_id" },
        { from: "Profile", to: "Patient", type: "OneToOne", joinColumnName: "patient_fk" },
      ],
    };
    // Only the side that holds the column knows the name.
    expect(errors(schema).map((i) => [i.entity, i.field])).toEqual([["Patient", "patient_id"]]);
  });

  test("INDEX_UNKNOWN_FIELD knows the FK column of a OneToOne the entity owns", () => {
    const schema: Schema = {
      entities: [
        { ...entity("Setting"), uniques: [{ fields: ["workspaceId", "label"] }], indexes: [{ fields: ["workspaceId"] }] },
        { ...entity("Workspace"), uniques: [{ fields: ["settingId"] }] },
      ],
      relationships: [{ from: "Setting", to: "Workspace", type: "OneToOne" }],
    };
    // Only the declaring side owns the key; Workspace has no settingId.
    expect(errors(schema).map((i) => [i.entity, i.field])).toEqual([["Workspace", "settingId"]]);
    const named: Schema = {
      entities: [{ ...entity("Setting"), uniques: [{ fields: ["homeWorkspaceId", "label"] }] }, entity("Workspace")],
      relationships: [{ from: "Setting", to: "Workspace", type: "OneToOne", to_name: "homeWorkspace" }],
    };
    expect(errors(named)).toEqual([]);
  });

  test("RELATIONSHIP_MALFORMED: entries without from/to are reported once, not as missing entities", () => {
    const schema = {
      entities: [entity("User"), entity("Session")],
      relationships: [{ name: "User", relationship: "hasMany", target: "Session" }],
    } as unknown as Schema;
    expect(errors(schema).map((i) => i.rule)).toEqual(["RELATIONSHIP_MALFORMED"]);
    expect(errors(schema)[0].message).toContain("it has: name, relationship, target");
  });

  test("REQUIRED_RELATIONSHIP_CYCLE: two-way and self-referencing required keys", () => {
    const schema: Schema = {
      entities: [entity("User"), entity("Workspace"), entity("Category")],
      relationships: [
        { from: "User", to: "Workspace", type: "ManyToOne" },
        { from: "Workspace", to: "User", type: "ManyToOne", to_name: "owner" },
        { from: "Category", to: "Category", type: "ManyToOne", to_name: "parent" },
      ],
    };
    expect(errors(schema).filter((i) => i.rule === "REQUIRED_RELATIONSHIP_CYCLE")).toHaveLength(2);
    const { schema: fixed } = fixSchema(schema);
    expect(errors(fixed)).toEqual([]);
    expect(fixed.relationships!.map((r) => Boolean(r.nullable))).toEqual([true, false, true]);
  });
});

describe("ENTITY_TABLE_COLLISION", () => {
  const collisions = (schema: Schema) => lintSchema(schema).issues.filter((i) => i.rule === "ENTITY_TABLE_COLLISION");
  const withTable = (name: string, table: string): SchemaEntity => ({ ...entity(name), table });

  test("[110.1] reports one error naming Member, member and the table member", () => {
    const found = collisions({ entities: [entity("Member"), entity("member")], relationships: [] });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "error", entity: "member" });
    expect(found[0].message).toContain('"Member"');
    expect(found[0].message).toContain('"member"');
    expect(found[0].message).toContain('table "member"');
    expect(found[0].message).toMatch(/Rename one entity/);
    expect(found[0].message).not.toMatch(/"table"/);
  });

  test("[110.2] reports Member and TeamMember with table member", () => {
    const found = collisions({ entities: [entity("Member"), withTable("TeamMember", "member")], relationships: [] });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "error", entity: "TeamMember" });
    expect(found[0].message).toContain('"Member"');
    expect(found[0].message).toContain('"TeamMember"');
    expect(found[0].message).toContain('table "member"');
    expect(found[0].message).toMatch(/Rename one entity or give one a distinct "table"/);
  });

  test("[110.3] compares table names without regard to letter case", () => {
    const found = collisions({ entities: [entity("Member"), withTable("TeamMember", "Member")], relationships: [] });
    expect(found).toHaveLength(1);
    expect(found[0].entity).toBe("TeamMember");
  });

  test("[110.4] reports names differing only by case even when tables differ", () => {
    const found = collisions({ entities: [entity("Member"), withTable("member", "member_record")], relationships: [] });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "error", entity: "member" });
    expect(found[0].message).toContain('"Member"');
    expect(found[0].message).toContain('"member"');
    expect(found[0].message).toMatch(/generated folders collide/);
    expect(found[0].message).toMatch(/case-insensitive/);
    expect(found[0].message).not.toMatch(/"table"/);
  });

  test("[110.5] reports nothing for entities with different table names", () => {
    expect(collisions({ entities: [entity("Member"), entity("TeamMember")], relationships: [] })).toEqual([]);
  });

  test("[110.6] leaves exact duplicates to DUPLICATE_ENTITY_NAME", () => {
    const issues = lintSchema({ entities: [entity("Contact"), entity("Contact")], relationships: [] }).issues;
    expect(issues.filter((i) => i.rule === "DUPLICATE_ENTITY_NAME").map((i) => i.entity)).toEqual(["Contact"]);
    expect(issues.filter((i) => i.rule === "ENTITY_TABLE_COLLISION")).toEqual([]);
  });

  test("[110.7] offers no automatic fix", () => {
    const schema: Schema = { entities: [entity("Member"), entity("member")], relationships: [] };
    expect(collisions(schema).map((i) => i.fixable)).toEqual([false]);
    const { schema: fixed, applied } = fixSchema(schema);
    expect(fixed.entities.map((e) => e.name)).toEqual(["Member", "member"]);
    expect(applied.filter((i) => i.rule === "ENTITY_TABLE_COLLISION")).toEqual([]);
    expect(collisions(fixed)).toHaveLength(1);
  });

  test("[110.8] the codegen naming fixtures cover Member and member", () => {
    const c = namingCases.cases.find((x) => x.error?.code === "ENTITY_TABLE_COLLISION");
    expect(c).toBeDefined();
    expect(c!.schema.entities.map((e) => e.name)).toEqual(["Member", "member"]);
    expect(c!.error).toEqual({ code: "ENTITY_TABLE_COLLISION", entity: "member" });
    expect(errors(c!.schema as unknown as Schema)[0]).toMatchObject({ rule: "ENTITY_TABLE_COLLISION", entity: "member" });
  });

  test("[110.9] reports each later entity once against the first entity it collides with", () => {
    const found = collisions({
      entities: [entity("Member"), withTable("TeamMember", "member"), entity("member")],
      relationships: [],
    });
    expect(found.map((i) => i.entity)).toEqual(["TeamMember", "member"]);
    for (const issue of found) expect(issue.message).toContain('"Member"');
  });

  test("[110.10] reports a case variant once when an exact duplicate is also present", () => {
    const issues = lintSchema({ entities: [entity("Contact"), entity("Contact"), entity("contact")], relationships: [] }).issues;
    expect(issues.filter((i) => i.rule === "DUPLICATE_ENTITY_NAME").map((i) => i.entity)).toEqual(["Contact"]);
    expect(issues.filter((i) => i.rule === "ENTITY_TABLE_COLLISION").map((i) => i.entity)).toEqual(["contact"]);
  });

  test("[110.11] reports differently spelled names that snake_case to the same table", () => {
    const found = collisions({ entities: [entity("UserProfile"), entity("user_profile")], relationships: [] });
    expect(found.map((i) => i.entity)).toEqual(["user_profile"]);
    expect(found[0].message).toContain('"UserProfile"');
    expect(found[0].message).toContain('"user_profile"');
    expect(found[0].message).toContain('table "user_profile"');
    expect(found[0].message).toMatch(/Rename one entity or give one a distinct "table"/);
  });

  test("ignores entities with invalid names and non-string tables without throwing", () => {
    const schema = { entities: [entity("Member"), { ...entity("Other"), table: 42 }, entity("")], relationships: [] } as unknown as Schema;
    const check = rules.find((r) => r.id === "ENTITY_TABLE_COLLISION")!.check;
    expect(() => check(schema)).not.toThrow();
    expect(check(schema)).toEqual([]);
  });
});

describe("warning rules", () => {
  test("IDENTIFIER_TOO_LONG warns on table, column and join table names (Postgres truncates; linus runs a 68-char join table in prod)", () => {
    const long = "A".repeat(10) + "b".repeat(60);
    const schema: Schema = {
      entities: [entity("Tag", [{ name: "x".repeat(64), type: "text" }]), entity(long)],
      relationships: [{ from: "Tag", to: long, type: "ManyToMany" }],
    };
    expect(lintSchema(schema).issues.filter((i) => i.rule === "IDENTIFIER_TOO_LONG")).toHaveLength(3);
  });

  test("each warning fires on a schema that compiles", () => {
    const schema: Schema = {
      entities: [
        { name: "Users", fields: [{ name: "email", type: "text" }, { name: "first_name", type: "text" }, { name: "lastName", type: "text" }, { name: "id", type: "uuid" }] },
        { name: "Order", created_at: true, updated_at: true, fields: [] },
      ],
      relationships: [{ from: "Order", to: "Users", type: "ManyToOne" }],
    };
    const result = lintSchema(schema);
    expect(result.errorCount).toBe(0);
    expect([...new Set(result.issues.map((i) => i.rule))].sort()).toEqual([
      "EMAIL_NOT_UNIQUE",
      "ENTITY_NAME_STYLE",
      "ENTITY_WITHOUT_FIELDS",
      "FIELD_NAME_STYLE",
      "FOREIGN_KEY_NOT_INDEXED",
      "ID_FIELD",
      "MISSING_TIMESTAMPS",
      "RESERVED_TABLE_NAME",
    ]);
    expect(fixSchema(schema).schema.entities[0].fields!.map((f) => f.name)).not.toContain("id");
  });
});

describe("REDUNDANT_ONE_TO_ONE_UNIQUE", () => {
  test("warns on a unique on exactly the OneToOne key and the fix removes only that entry", () => {
    const schema: Schema = {
      entities: [
        { ...entity("Setting"), uniques: [{ fields: ["workspaceId"] }, { fields: ["workspaceId", "label"] }] },
        entity("Workspace"),
      ],
      relationships: [{ from: "Setting", to: "Workspace", type: "OneToOne" }],
    };
    const found = lintSchema(schema).issues.filter((i) => i.rule === "REDUNDANT_ONE_TO_ONE_UNIQUE");
    expect(found).toEqual([expect.objectContaining({ severity: "warning", entity: "Setting", field: "workspaceId", fixable: true })]);
    expect(fixSchema(schema).schema.entities[0].uniques).toEqual([{ fields: ["workspaceId", "label"] }]);
  });
});

describe("ENTITY_NAME_STYLE acronyms", () => {
  test("warns on a run of capitals with the name to use, and has no fix", () => {
    const issues = lintSchema({ entities: [entity("SLAPolicy"), entity("WorkspaceAPIKey"), entity("Invoice")] }).issues.filter(
      (i) => i.rule === "ENTITY_NAME_STYLE"
    );
    expect(issues.map((i) => [i.entity, i.severity, i.fixable])).toEqual([
      ["SLAPolicy", "warning", false],
      ["WorkspaceAPIKey", "warning", false],
    ]);
    expect(issues[0].message).toContain('"s_l_a_policy"');
    expect(issues[0].message).toContain('"slapolicyId"');
    expect(issues[0].message).toContain('"SlaPolicy" to get "sla_policy" and "slaPolicyId"');
    expect(issues[1].message).toContain('"WorkspaceApiKey" to get "workspace_api_key"');
  });
});

describe("REDUNDANT_MANY_TO_MANY", () => {
  const bookClub = (): Schema => ({
    entities: [
      entity("Member"),
      entity("ReadingGroup"),
      entity("GroupMembership", [{ name: "joined_date", type: "date" }, { name: "role", type: "enum", values: ["member", "admin"] }]),
    ],
    relationships: [
      { from: "Member", to: "ReadingGroup", type: "ManyToMany" },
      { from: "GroupMembership", to: "Member", type: "ManyToOne" },
      { from: "ReadingGroup", to: "GroupMembership", type: "OneToMany" },
    ],
  });
  const redundant = (schema: Schema) => lintSchema(schema).issues.filter((i) => i.rule === "REDUNDANT_MANY_TO_MANY");

  test("warns on a ManyToMany a join entity already models, either declaration direction", () => {
    expect(redundant(bookClub())).toEqual([
      expect.objectContaining({ severity: "warning", entity: "Member", relationship: "Member ManyToMany ReadingGroup", fixable: true }),
    ]);
    expect(redundant(bookClub())[0].message).toContain('"GroupMembership"');
  });

  test("fixSchema removes only the direct ManyToMany", () => {
    const { schema, applied } = fixSchema(bookClub());
    expect(applied.map((i) => i.rule)).toEqual(["REDUNDANT_MANY_TO_MANY"]);
    expect(schema.relationships!.map((r) => r.type)).toEqual(["ManyToOne", "OneToMany"]);
    expect(redundant(schema)).toEqual([]);
  });

  test("no warning without a join entity linking both sides", () => {
    const schema = bookClub();
    schema.relationships = schema.relationships!.filter((r) => r.from !== "ReadingGroup");
    expect(redundant(schema)).toEqual([]);
  });
});

describe("api", () => {
  test("every rule has a unique id", () => {
    expect(new Set(rules.map((r) => r.id)).size).toBe(rules.length);
  });

  test("malformed input lints instead of throwing", () => {
    expect(lintSchema(null as unknown as Schema).errorCount).toBe(1);
    expect(lintSchema({} as Schema).issues).toEqual([]);
    expect(() => lintSchema({ entities: [{ name: "A", fields: [{}] }] } as unknown as Schema)).not.toThrow();
  });

  test("fixSchema does not mutate its input", () => {
    const input = namingCases.cases[0].schema as unknown as Schema;
    const before = JSON.stringify(input);
    fixSchema(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  test("formatLintReport lists errors before warnings", () => {
    const report = formatLintReport(lintSchema(namingCases.cases[0].schema as unknown as Schema));
    const lines = report.split("\n");
    expect(lines[1]).toMatch(/^- ERROR FIELD_RELATIONSHIP_COLLISION Contact\.notes: .*"notes_text".*\(auto-fixable\)$/);
    expect(lines.slice(2).every((l) => l.startsWith("- WARNING"))).toBe(true);
    expect(formatLintReport(lintSchema({ entities: [] }))).toBe("No schema issues found.");
  });
});

describe("index and unique coverage", () => {
  const scoped = (uniques?: { fields: string[] }[]): Schema => ({
    entities: [entity("Organization"), { ...entity("Member", [{ name: "email", type: "text" }]), uniques }],
    relationships: [{ from: "Member", to: "Organization", type: "ManyToOne" }],
  });
  const issue = (schema: Schema, rule: string) => lintSchema(schema).issues.find((i) => i.rule === rule);

  test("a unique that starts with the foreign key indexes it", () => {
    expect(issue(scoped(), "FOREIGN_KEY_NOT_INDEXED")).toBeDefined();
    expect(issue(scoped([{ fields: ["organizationId", "email"] }]), "FOREIGN_KEY_NOT_INDEXED")).toBeUndefined();
  });

  test("an index led by the relationship name or the joinColumnName indexes the foreign key", () => {
    const schema = (index: string, joinColumnName?: string): Schema => ({
      entities: [{ ...entity("Visit"), indexes: [{ fields: [index, "label"] }] }, entity("Patient")],
      relationships: [{ from: "Visit", to: "Patient", type: "ManyToOne", joinColumnName }],
    });
    expect(issue(schema("patient"), "FOREIGN_KEY_NOT_INDEXED")).toBeUndefined();
    expect(issue(schema("patient_id", "patient_id"), "FOREIGN_KEY_NOT_INDEXED")).toBeUndefined();
    // Not indexed: the warning names the column the database has.
    expect(issue(schema("label", "patient_id"), "FOREIGN_KEY_NOT_INDEXED")?.message).toContain('"patient_id"');
  });

  test("email unique per tenant is enough, and the fix names the schema's own spelling", () => {
    expect(issue(scoped([{ fields: ["organizationId", "email"] }]), "EMAIL_NOT_UNIQUE")).toBeUndefined();
    expect(issue(scoped(), "EMAIL_NOT_UNIQUE")?.message).toContain('"unique": true');
    const platform = scoped();
    platform.entities[0].fields = [{ name: "label", type: "text", isIndex: false }];
    expect(issue(platform, "EMAIL_NOT_UNIQUE")?.message).toContain('"isUnique": true');
  });

  test("a OneToOne's join column can be indexed", () => {
    const schema: Schema = {
      entities: [entity("Party"), { ...entity("Person"), uniques: [{ fields: ["partyId", "label"] }] }],
      relationships: [{ from: "Person", to: "Party", type: "OneToOne" }],
    };
    expect(issue(schema, "INDEX_UNKNOWN_FIELD")).toBeUndefined();
    schema.entities[1].uniques = [{ fields: ["nopeId"] }];
    expect(issue(schema, "INDEX_UNKNOWN_FIELD")).toBeDefined();
  });
});

describe("ManyToOne over implied inverse (#111)", () => {
  type Rel = NonNullable<Schema["relationships"]>[number];
  const pointer = (extra: Partial<Rel> = {}): Rel => ({ from: "Workspace", to: "User", type: "ManyToOne", to_name: "owner", nullable: true, ...extra });
  const backRef: Rel = { from: "User", to: "Workspace", type: "ManyToOne" };
  const schemaOf = (user: Partial<SchemaEntity>, relationships: Rel[], workspace: Partial<SchemaEntity> = {}): Schema => ({
    entities: [{ ...entity("Workspace"), ...workspace }, { ...entity("User"), ...user }],
    relationships,
  });
  const withRule = (schema: Schema, rule: string) => lintSchema(schema).issues.filter((i) => i.rule === rule);
  const sortedIssues = (schema: Schema) =>
    lintSchema(schema).issues.map((i) => `${i.rule}|${i.entity ?? ""}|${i.field ?? ""}`).sort();

  test("[111.1] accepts an index on the back reference's foreign key when the pointer is declared first", () => {
    const schema = schemaOf({ indexes: [{ fields: ["workspaceId"] }] }, [pointer(), backRef]);
    expect(withRule(schema, "INDEX_UNKNOWN_FIELD")).toEqual([]);
  });

  test("[111.2] accepts an index on the back reference's foreign key when the back reference is declared first", () => {
    const schema = schemaOf({ indexes: [{ fields: ["workspaceId"] }] }, [backRef, pointer()]);
    expect(withRule(schema, "INDEX_UNKNOWN_FIELD")).toEqual([]);
  });

  test("[111.3] accepts a unique on the back reference's foreign key when the pointer is declared first", () => {
    const schema = schemaOf(
      { fields: [{ name: "email", type: "text" }], uniques: [{ fields: ["workspaceId", "email"] }] },
      [pointer(), backRef],
    );
    expect(withRule(schema, "INDEX_UNKNOWN_FIELD")).toEqual([]);
  });

  test("[111.4] reports INDEX_UNKNOWN_FIELD for an index on a column no relationship creates", () => {
    const schema = schemaOf({ indexes: [{ fields: ["ghostId"] }] }, [pointer(), backRef]);
    const found = withRule(schema, "INDEX_UNKNOWN_FIELD").filter((i) => i.entity === "User");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "error", field: "ghostId" });
  });

  test("[111.5] reports no field collision with the dropped implied inverse's property", () => {
    const user = { fields: [{ name: "workspaces", type: "text" }] };
    expect(withRule(schemaOf(user, [pointer(), backRef]), "FIELD_RELATIONSHIP_COLLISION")).toEqual([]);
    expect(withRule(schemaOf(user, [backRef, pointer()]), "FIELD_RELATIONSHIP_COLLISION")).toEqual([]);
  });

  test("[111.6] keeps the lint result unchanged when the pointer sets bi_directional to false", () => {
    const user = { indexes: [{ fields: ["workspaceId"] }] };
    const pointerFirst = schemaOf(user, [pointer({ bi_directional: false }), backRef]);
    const backRefFirst = schemaOf(user, [backRef, pointer({ bi_directional: false })]);
    expect(withRule(pointerFirst, "INDEX_UNKNOWN_FIELD")).toEqual([]);
    expect(sortedIssues(pointerFirst)).toEqual(sortedIssues(backRefFirst));
  });

  test("[111.7] warns that the back reference's foreign key has no index when the pointer is declared first", () => {
    const found = withRule(schemaOf({}, [pointer(), backRef]), "FOREIGN_KEY_NOT_INDEXED").filter((i) => i.entity === "User");
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain("workspaceId");
  });

  test("[111.8] reports no relationship clash between the dropped inverse and another relationship's property", () => {
    const manyToMany: Rel = { from: "User", to: "Workspace", type: "ManyToMany", to_name: "workspaces" };
    expect(withRule(schemaOf({}, [pointer(), backRef, manyToMany]), "RELATIONSHIP_PROPERTY_CLASH")).toEqual([]);
    expect(withRule(schemaOf({}, [backRef, pointer(), manyToMany]), "RELATIONSHIP_PROPERTY_CLASH")).toEqual([]);
  });

  test("[111.9] reports a field that collides with the kept ManyToOne's relation property when the pointer is declared first", () => {
    const schema = schemaOf({ fields: [{ name: "workspace", type: "text" }] }, [pointer(), backRef]);
    const found = withRule(schema, "FIELD_RELATIONSHIP_COLLISION").filter((i) => i.entity === "User");
    expect(found).toHaveLength(1);
    expect(found[0].field).toBe("workspace");
  });

  test("[111.10] accepts indexes on both foreign keys when neither ManyToOne sets to_name", () => {
    const schema = schemaOf(
      { indexes: [{ fields: ["workspaceId"] }] },
      [{ from: "Workspace", to: "User", type: "ManyToOne", nullable: true }, backRef],
      { indexes: [{ fields: ["userId"] }] },
    );
    expect(withRule(schema, "INDEX_UNKNOWN_FIELD")).toEqual([]);
  });

  test("[111.11] covers the pointer-first back reference in the codegen naming fixtures", () => {
    const c = namingCases.cases.find((x) => x.name === "ManyToOne back reference declared after a named pointer keeps its foreign key");
    expect(c).toBeDefined();
    expect(c!.error).toBeNull();
    expect(c!.schema.relationships).toEqual([pointer(), backRef]);
    expect(errors(c!.schema as unknown as Schema)).toEqual([]);
  });
});

describe("appendOnly entities", () => {
  const withRule = (schema: Schema, id: string) => lintSchema(schema).issues.filter((i) => i.rule === id);
  const audit = (props: Record<string, unknown>, fields: SchemaField[] = [{ name: "action", type: "text" }]): Schema => ({
    entities: [{ name: "AuditEvent", ...props, fields } as SchemaEntity],
    relationships: [],
  });
  const updatedAtField: SchemaField = { name: "updated_at", type: "timestamptz" };

  test("[109.1] lints an appendOnly entity with created_at and no updated_at without MISSING_TIMESTAMPS", () => {
    const schema = audit({ appendOnly: true, created_at: true });
    expect(withRule(schema, "MISSING_TIMESTAMPS")).toEqual([]);
    expect(withRule(schema, "APPEND_ONLY_UPDATED_AT")).toEqual([]);
  });

  test("[109.2] warns when an entity sets both appendOnly and updated_at", () => {
    const schema = audit({ appendOnly: true, created_at: true, updated_at: true });
    const found = withRule(schema, "APPEND_ONLY_UPDATED_AT");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ entity: "AuditEvent", severity: "warning" });
    expect(found[0].field).toBeUndefined();
    expect(found[0].message).toContain("AuditEvent");
    expect(found[0].message).toContain("appendOnly");
    expect(found[0].message).toContain('Remove "updated_at": true');
    expect(withRule(schema, "MISSING_TIMESTAMPS")).toEqual([]);
  });

  test("[109.3] warns when an appendOnly entity has a field named updated_at", () => {
    const schema = audit({ appendOnly: true, created_at: true }, [{ name: "action", type: "text" }, updatedAtField]);
    const found = withRule(schema, "APPEND_ONLY_UPDATED_AT");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ entity: "AuditEvent", severity: "warning", field: "updated_at" });
    expect(found[0].message).toContain('Remove the "updated_at" field');
    expect(found[0].message).not.toContain('"updated_at": true');
  });

  test("[109.4] keeps MISSING_TIMESTAMPS for an appendOnly entity without created_at", () => {
    const found = withRule(audit({ appendOnly: true }), "MISSING_TIMESTAMPS");
    expect(found).toHaveLength(1);
    expect(found[0].entity).toBe("AuditEvent");
    expect(found[0].message).toContain("created_at");
    expect(found[0].message).not.toContain("updated_at");
  });

  test("[109.5] keeps MISSING_TIMESTAMPS for an entity with appendOnly set to false", () => {
    const schema = audit({ appendOnly: false, created_at: true });
    const found = withRule(schema, "MISSING_TIMESTAMPS");
    expect(found).toHaveLength(1);
    expect(found[0].entity).toBe("AuditEvent");
    expect(found[0].message).toContain("updated_at");
    expect(withRule(schema, "APPEND_ONLY_UPDATED_AT")).toEqual([]);
  });

  test("[109.6] reports one warning when an appendOnly entity has both the updated_at flag and field", () => {
    const schema = audit({ appendOnly: true, created_at: true, updated_at: true }, [updatedAtField]);
    const found = withRule(schema, "APPEND_ONLY_UPDATED_AT");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ entity: "AuditEvent", field: "updated_at" });
    expect(found[0].message).toContain('Remove both "updated_at": true and the "updated_at" field');
  });

  test("[109.7] offers no automatic fix for APPEND_ONLY_UPDATED_AT", () => {
    const schema = audit({ appendOnly: true, created_at: true, updated_at: true }, [updatedAtField]);
    expect(withRule(schema, "APPEND_ONLY_UPDATED_AT").map((i) => i.fixable)).toEqual([false]);
    const { schema: fixed, applied } = fixSchema(schema);
    expect(fixed.entities[0].updated_at).toBe(true);
    expect(fixed.entities[0].fields!.map((f) => f.name)).toContain("updated_at");
    expect(applied.filter((i) => i.rule === "APPEND_ONLY_UPDATED_AT")).toEqual([]);
  });

  test('[109.8] treats appendOnly set to the string "true" as not appendOnly', () => {
    const first = audit({ appendOnly: "true", created_at: true, updated_at: true });
    const second = audit({ appendOnly: "true", created_at: true });
    expect(withRule(first, "APPEND_ONLY_UPDATED_AT")).toEqual([]);
    const found = withRule(second, "MISSING_TIMESTAMPS");
    expect(found).toHaveLength(1);
    expect(found[0].entity).toBe("AuditEvent");
  });

  test('[109.9] accepts an appendOnly entity with "updated_at": false and a created_at field', () => {
    const schema = audit({ appendOnly: true, updated_at: false }, [{ name: "created_at", type: "timestamptz" }]);
    expect(withRule(schema, "MISSING_TIMESTAMPS")).toEqual([]);
    expect(withRule(schema, "APPEND_ONLY_UPDATED_AT")).toEqual([]);
  });
});
