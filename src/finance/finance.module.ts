import { StoredValueController } from './stored-value.controller';
import { MemberModule } from '../member/member.module';
import { OrdersModule } from '../orders/orders.module';
import { SqbController } from './sqb.controller';
import { OperationsController } from './operations.controller';
import { Module } from '@nestjs/common';
import { FinanceController } from './finance.controller';
import { FinanceService } from './finance.service';
import { PrismaModule } from '../prisma/prisma.module';

@Module({
    imports: [PrismaModule, OrdersModule, MemberModule],
    controllers: [FinanceController, OperationsController, SqbController, StoredValueController],
    providers: [FinanceService],
    exports: [FinanceService],
})
export class FinanceModule {}