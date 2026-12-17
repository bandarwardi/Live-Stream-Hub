import { IsInt, IsMongoId, IsString, Matches, Max, Min, MaxLength } from 'class-validator';

export class WithdrawalQuoteDto {
  @IsInt() @Min(1) @Max(Number.MAX_SAFE_INTEGER)
  diamonds: number;
}

export class CreateWithdrawalDto extends WithdrawalQuoteDto {
  @IsMongoId()
  payoutMethodId: string;

  @IsString() @Matches(/^[A-Za-z0-9_-]{12,128}$/)
  requestId: string;

  @IsString() @Matches(/^[a-f0-9]{64}$/)
  policyVersion: string;
}

export class WithdrawalHistoryQueryDto {
  @IsString() @Matches(/^[1-9]\d{0,5}$/) @MaxLength(6)
  page = '1';

  @IsString() @Matches(/^(10|20|50)$/)
  limit = '20';
}
