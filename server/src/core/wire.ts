// Unit conversions and protocol numbers, by name.

/** Milliseconds in one second. */
export const MS_PER_SECOND = 1000;
/** Seconds in one minute. */
export const SECONDS_PER_MINUTE = 60;
/** Seconds in one hour. */
export const SECONDS_PER_HOUR = 3600;
/** Seconds in one day. */
export const SECONDS_PER_DAY = 86_400;
/** Milliseconds in one minute. */
export const MS_PER_MINUTE = 60_000;
/** Milliseconds in one hour. */
export const MS_PER_HOUR = 3_600_000;
/** Bytes in one kibibyte. */
export const BYTES_PER_KIBIBYTE = 1024;
/** Bytes in one mebibyte, the unit upload limits are shown in. */
export const BYTES_PER_MEBIBYTE = 1_048_576;
/** Bytes in one gibibyte, the unit a whole number of them is shown in. */
export const BYTES_PER_GIBIBYTE = 1_073_741_824;
/** The most bytes of UTF-8 one UTF-16 code unit (one place in a JS string) takes: a character past U+FFFF is two units in four bytes. */
export const MAX_UTF8_BYTES_PER_CODE_UNIT = 3;

/** The HTTP statuses this server answers with by hand. */
export const HttpStatus = {
  Ok: 200,
  PartialContent: 206,
  Found: 302,
  BadRequest: 400,
  Unauthorized: 401,
  Forbidden: 403,
  NotFound: 404,
  MethodNotAllowed: 405,
  Conflict: 409,
  PayloadTooLarge: 413,
  RangeNotSatisfiable: 416,
  TooManyRequests: 429,
  InternalServerError: 500,
  BadGateway: 502,
  ServiceUnavailable: 503,
} as const;
