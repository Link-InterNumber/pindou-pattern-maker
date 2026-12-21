/** 应用级错误：带 HTTP 状态码、稳定错误码与面向用户的中文说明。 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  /** 校验错误时出错的字段（如尺寸编辑的 widthCm/cols/mmPerCell/ratioLocked），供界面就地提示。 */
  readonly field?: string;

  constructor(statusCode: number, code: string, message: string, field?: string) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.field = field;
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

export function badRequest(code: string, message: string): AppError {
  return new AppError(400, code, message);
}

export function notFound(code: string, message: string): AppError {
  return new AppError(404, code, message);
}

export function payloadTooLarge(code: string, message: string): AppError {
  return new AppError(413, code, message);
}

export function unsupportedMedia(code: string, message: string): AppError {
  return new AppError(415, code, message);
}

export function unprocessable(code: string, message: string): AppError {
  return new AppError(422, code, message);
}
