import { CliError, type Detail, type EntityKind } from "@ztcli/domain";
import type { Config } from "@ztcli/security";

export function assertWriteEnabled(config: Config): void {
  if (config.allow_write === false) {
    throw new CliError("POLICY_DENIED", "当前配置已禁止写入操作（allow_write 为 false）", {
      reason: "write_disabled",
    });
  }
}

export function hasConfiguredWriteScope(config: Config): boolean {
  return config.allowed_products.length > 0 || config.allowed_projects.length > 0;
}

// 仅在配置了非空 allowed_products / allowed_projects 时做作用域校验；空数组或未配置即不限制。
export function assertContainerWriteScope(
  config: Config,
  container: { productId?: number | null | undefined; projectId?: number | null | undefined },
): void {
  const productId = container.productId ?? null;
  const projectId = container.projectId ?? null;

  if (
    config.allowed_products.length > 0 &&
    productId !== null &&
    !config.allowed_products.includes(productId)
  ) {
    throw new CliError(
      "POLICY_DENIED",
      `目标产品 ${productId} 不在 allowed_products 允许范围内，禁止写入`,
      { reason: "product_not_allowed", product_id: productId },
    );
  }

  if (
    config.allowed_projects.length > 0 &&
    projectId !== null &&
    !config.allowed_projects.includes(projectId)
  ) {
    throw new CliError(
      "POLICY_DENIED",
      `目标项目 ${projectId} 不在 allowed_projects 允许范围内，禁止写入`,
      { reason: "project_not_allowed", project_id: projectId },
    );
  }
}

export function assertWriteEntityScope(config: Config, kind: EntityKind, detail: Detail): void {
  // 任务必须归属项目，缺陷和需求必须归属产品。缺陷可以不关联项目。
  if (kind === "task" && config.allowed_projects.length && !detail.project) {
    throw new CliError("POLICY_DENIED", "无法核实任务所属项目，禁止写入", {
      reason: "missing_project",
    });
  }
  if (kind !== "task" && config.allowed_products.length && !detail.product) {
    throw new CliError("POLICY_DENIED", "无法核实单据所属产品，禁止写入", {
      reason: "missing_product",
    });
  }
  assertContainerWriteScope(config, {
    productId: detail.product?.id ?? null,
    projectId: detail.project?.id ?? null,
  });
}

export function assertWriteProjectScope(config: Config, projectId: number): void {
  assertContainerWriteScope(config, { projectId });
}

export function validateMailtoAccounts(mailto: readonly string[] | undefined): string[] {
  if (!mailto || mailto.length === 0) return [];
  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const raw of mailto) {
    const item = raw.replace(/[\r\n\p{Cc}]+/gu, "").trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    normalized.push(item);
  }

  return normalized;
}
