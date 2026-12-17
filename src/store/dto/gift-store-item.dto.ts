import { IsMongoId } from 'class-validator';
import { PurchaseStoreItemDto } from './purchase-store-item.dto';

export class GiftStoreItemDto extends PurchaseStoreItemDto {
  @IsMongoId()
  recipientId: string;
}
