import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

export class AdminWithdrawalActionDto {
  @IsString() @Matches(/^[A-Za-z0-9_-]{12,128}$/)
  actionId: string;

  @IsString() @MaxLength(500) @Matches(/\S/)
  reason: string;
}

export class StartWithdrawalPaymentDto extends AdminWithdrawalActionDto {
  @IsString() @MaxLength(200) @Matches(/\S/)
  paymentReference: string;

  @IsOptional() @IsString() @MaxLength(1000)
  paymentProofReference?: string;
}

export class CompleteWithdrawalPaymentDto extends AdminWithdrawalActionDto {
  @IsString() @MaxLength(200) @Matches(/\S/)
  paymentReference: string;

  @IsString() @MaxLength(1000) @Matches(/\S/)
  paymentProofReference: string;
}

export class SetFinancialVerificationDto extends AdminWithdrawalActionDto {
  @IsBoolean()
  verified: boolean;
}

export class UpdateWithdrawalPolicyDto {
  @IsString() @IsIn(['USD'])
  currency: 'USD';

  @IsBoolean()
  enabled: boolean;

  @IsInt() @Min(100) @Max(100000000)
  diamondsPerUsd: number;

  @IsInt() @Min(1) @Max(1000000000)
  minimumDiamonds: number;

  @IsInt() @Min(1) @Max(100000000)
  maximumUsdCents: number;

  @IsInt() @Min(1) @Max(1000000000)
  dailyLimitUsdCents: number;

  @IsInt() @Min(1) @Max(10000000000)
  monthlyLimitUsdCents: number;

  @IsInt() @Min(0) @Max(9999)
  feeBps: number;

  @IsInt() @Min(0) @Max(365)
  settlementDays: number;

  @IsInt() @Min(1) @Max(20)
  maxOpenRequests: number;

  @IsBoolean()
  requireVerifiedAccount: boolean;

  @IsString() @Matches(/^[A-Za-z0-9_-]{12,128}$/)
  actionId: string;

  @IsString() @MaxLength(500) @Matches(/\S/)
  reason: string;
}
