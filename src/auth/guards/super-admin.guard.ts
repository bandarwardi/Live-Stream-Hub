import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { AdminRole } from '../../admins/schemas/admin.schema';

@Injectable()
export class SuperAdminGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const actor = context.switchToHttp().getRequest().user;
    if (!actor?.isAdmin || actor.role !== AdminRole.SUPER_ADMIN) {
      throw new ForbiddenException('هذه العملية متاحة للمدير الأعلى فقط');
    }
    return true;
  }
}
