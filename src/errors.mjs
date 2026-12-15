// 纯叶子模块：两类对外错误。零内部 import。
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.code = 'ERR_USAGE';
  }
}

export class PolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PolicyError';
    this.code = 'ERR_POLICY';
  }
}
