---
name: 环境变量安全解析
description: 使用 safeParseInt 替代 parseInt 解析环境变量
type: reference
category: shared
scope: global
---

# 环境变量安全解析

## 规则

解析环境变量中的数值时，**必须使用 `safeParseInt`**，禁止使用原生的 `parseInt`。

## 原因

- `parseInt("123abc")` 会静默返回 `123`，导致错误配置被忽略
- `safeParseInt` 会在格式非法时抛出明确错误或使用默认值

## 示例

```typescript
// ❌ 错误
const port = parseInt(process.env.PORT);

// ✅ 正确
import { safeParseInt } from "@gitnexus/shared";
const port = safeParseInt(process.env.PORT, 3000);
```

**Why:** 防止非法环境变量被静默解析，确保配置安全。

**How to apply:**
1. 所有从 `process.env` 读取的整数配置都使用 `safeParseInt`
2. 始终提供合理的默认值
3. 在 `.env.example` 中明确标注配置项和示例值
