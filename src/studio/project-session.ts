/** Versions editable project work independently of transport and renderer state. */
export class ProjectSession {
  private generation = 0;
  private revision = 0;

  invalidate(): void {
    this.generation++;
  }

  changed(): void {
    this.revision++;
  }

  getGeneration(): number {
    return this.generation;
  }

  getRevision(): number {
    return this.revision;
  }

  capture(): () => boolean {
    const { generation, revision } = this;
    return () => this.generation === generation && this.revision === revision;
  }
}
