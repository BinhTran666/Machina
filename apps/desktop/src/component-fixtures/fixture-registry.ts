import { type ComponentFixture, isComponentFixture } from "./define-fixture";

export type FixtureEntry = {
  id: string;
  file: string;
  fixture: ComponentFixture;
};

const modules = import.meta.glob<Record<string, unknown>>("../**/*.fixture.tsx", {
  eager: true,
});

function fixtureBaseId(relativePath: string): string {
  return relativePath.replace(/^\.\.\//, "").replace(/\.fixture\.tsx$/, "");
}

export const allFixtures: FixtureEntry[] = Object.entries(modules)
  .flatMap(([path, mod]) => {
    const base = fixtureBaseId(path);
    const file = path.replace(/^\.\.\//, "apps/desktop/src/");
    return Object.entries(mod).flatMap(([exportName, value]) => {
      if (!isComponentFixture(value)) return [];
      return [{ id: `${base}:${exportName}`, file, fixture: value }];
    });
  })
  .sort((a, b) => a.id.localeCompare(b.id));

const byId = new Map(allFixtures.map((entry) => [entry.id, entry]));

export function findFixture(id: string): FixtureEntry | undefined {
  return byId.get(id);
}
