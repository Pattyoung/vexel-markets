import { Transform } from "class-transformer";
import { IsEmail, IsIn, IsOptional, IsString, IsUUID, Length, Matches, MaxLength } from "class-validator";

const trim = ({ value }: { value: unknown }) => typeof value === "string" ? value.trim() : value;
export const staffRoles = ["operations", "finance", "catalog", "auditor"] as const;
export type Role = "customer" | typeof staffRoles[number];
export const assetClasses = ["forex", "metals", "energies", "indices", "stocks", "crypto"] as const;

export class LoginDto {
  @IsEmail() @MaxLength(150) email!: string;
  @IsString() @Length(12, 128) password!: string;
  @IsOptional() @IsString() @Matches(/^[0-9]{6}$/) otp?: string;
}

export class ProfileDto {
  @Transform(trim) @IsString() @Length(1, 80) displayName!: string;
}
export class PasswordDto {
  @IsString() @Length(12,128) currentPassword!: string;
  @IsString() @Length(12,128) newPassword!: string;
}

export class RegisterDto extends ProfileDto {
  @IsEmail() @Matches(/\.test$/i) @MaxLength(150) email!: string;
  @IsString() @Length(12, 128) password!: string;
  @IsString() @Length(32, 128) invitation!: string;
}

export class AccountDto {
  @Matches(/^[A-Z]{3}$/) currency!: string;
}

export class AmountDto extends AccountDto {
  @IsString() @Matches(/^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,12})?$/) amount!: string;
}

export class PaymentAmountDto extends AmountDto {
  @IsOptional() @IsUUID("4") paymentId?: string;
}

export class TransferDto extends AmountDto {
  @IsUUID("4") sourceId!: string;
  @IsUUID("4") destinationId!: string;
}

export class ReasonDto {
  @Transform(trim) @IsString() @Length(4, 200) reason!: string;
}

export class UserStatusDto extends ReasonDto {
  @IsIn(["active", "disabled"]) status!: "active" | "disabled";
}

export class CustomerStatusDto extends ReasonDto {
  @IsIn(["eligible", "restricted"]) status!: "eligible" | "restricted";
}

export class AccountStatusDto extends ReasonDto {
  @IsIn(["active", "restricted"]) status!: "active" | "restricted";
}

export class InstrumentDto {
  @IsString() @Matches(/^[A-Z0-9][A-Z0-9._/-]{1,19}$/) symbol!: string;
  @Transform(trim) @IsString() @Length(2, 100) name!: string;
  @IsIn(assetClasses) assetClass!: typeof assetClasses[number];
  @IsString() @Matches(/^[A-Z0-9]{2,8}$/) baseCurrency!: string;
  @IsString() @Matches(/^[A-Z]{3}$/) quoteCurrency!: string;
}

export class ListingDto extends ReasonDto {
  @IsIn(["listed", "unlisted"]) status!: "listed" | "unlisted";
}
